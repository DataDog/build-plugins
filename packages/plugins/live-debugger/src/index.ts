// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { readFileSync } from '@dd/core/helpers/fs';
import {
    WorkerStartupError,
    WorkerTerminatedError,
    acquireSharedWorkerPool,
    getTransformWorkerCount,
    resolveWorkerScript,
} from '@dd/core/helpers/workerPool';
import type { GetPlugins, GlobalContext, PluginOptions } from '@dd/core/types';
import { InjectPosition } from '@dd/core/types';
import remapping from '@jridgewell/remapping';
import type { SourceMapInput } from '@jridgewell/remapping';
import { decodedMappings, TraceMap, traceSegment } from '@jridgewell/trace-mapping';
import path from 'path';
import type { TransformResult, UnpluginBuildContext } from 'unplugin';

import { CONFIG_KEY, DEFAULT_EXCLUDE, DEFAULT_FILE_EXTENSIONS, PLUGIN_NAME } from './constants';
import {
    createFileFilter,
    createSymbolCollectionFilter,
    getNativeExcludePatterns,
    getNativeIncludePatterns,
} from './filter';
import { getRepositoryRoot } from './paths';
import { getRuntimeBootstrap } from './runtime-bootstrap';
import { mapUninstrumentedPositions } from './symbol-table/trace-range';
import type { ModuleUninstrumentedFunction } from './symbol-table/types';
import { getSymbolTablePlugin } from './symbol-table';
import { getFunctionIdPath, isOutsideRoot } from './transform/functionIdPath';
import type {
    InstrumentFileResult,
    LiveDebuggerWorkerInitData,
    LiveDebuggerWorkerTask,
} from './transform/instrumentFile';
import { instrumentFile } from './transform/instrumentFile';
import { targetSupportsOptionalChaining } from './transform/targetCompat';
import {
    HAS_EXPORT_SYNTAX,
    HAS_FUNCTION_SYNTAX,
    containsUnsupportedImports,
    transformCode,
} from './transform';
import type { LiveDebuggerOptions, LiveDebuggerOptionsWithDefaults } from './types';
import { validateOptions } from './validate';

const WORKER_FILENAME = 'live-debugger-worker.js';
const TRACE_MAPPING_RUNTIME = { TraceMap, decodedMappings, traceSegment };

export { CONFIG_KEY, PLUGIN_NAME };

const DD_LD_LIMIT = Number(process.env.DD_LD_LIMIT) || Infinity;

// Published as `helpers.liveDebugger`. Setting `exclude` or `fileExtensions`
// replaces that option's defaults, so consumers spread these to add to them instead.
export const helpers = {
    exclude: DEFAULT_EXCLUDE,
    fileExtensions: DEFAULT_FILE_EXTENSIONS,
};

// Export types for factory integration
export type types = {
    LiveDebuggerOptions: LiveDebuggerOptions;
};

export const getLiveDebuggerPlugin = (
    pluginOptions: LiveDebuggerOptionsWithDefaults,
    context: GlobalContext,
): PluginOptions => {
    const log = context.getLogger(PLUGIN_NAME);
    const shouldInstrumentFile = createFileFilter(pluginOptions);
    const shouldCollectSymbols = createSymbolCollectionFilter(pluginOptions, shouldInstrumentFile);

    let instrumentedCount = 0;
    let failedCount = 0;
    let skippedByCommentCount = 0;
    let skippedFileCount = 0;
    let skippedUnsupportedCount = 0;
    let transformedFileCount = 0;
    let totalFunctions = 0;
    let totalFilesWithFunctions = 0;
    let repositoryRoot: string | undefined;
    let hasLoggedWorkerFallback = false;
    // Rollup's `moduleContext` option, normalized: the value of `this` at the top level of each
    // module. Only Rollup and Vite set it, as they warn about `this` there. Other bundlers can
    // treat a file Babel parses as a module, such as TypeScript with only type imports, as
    // CommonJS.
    let getModuleContext: ((id: string) => string) | undefined;
    const recordModuleContext = (inputOptions: ModuleContextOptions) => {
        // Defensive: a bundler that runs Rollup plugins may not provide it.
        getModuleContext =
            typeof inputOptions.moduleContext === 'function'
                ? inputOptions.moduleContext
                : undefined;
    };
    // Looked up on the first transform, once the bundler has set the build root.
    const getFunctionIdRoot = () => {
        if (repositoryRoot === undefined) {
            repositoryRoot = getRepositoryRoot(context.buildRoot) ?? context.buildRoot;
        }
        return repositoryRoot;
    };

    const collectCachedModuleSymbols = (
        moduleId: string,
        code: string,
        sourceMap?: unknown,
        knownReadableIds?: ReadonlySet<string>,
    ): ModuleUninstrumentedFunction[] => {
        const root = getFunctionIdRoot();
        const relativePath = getFunctionIdPath(moduleId, root);
        if (isOutsideRoot(relativePath)) {
            return [];
        }

        // Without a source map (e.g. Rollup/Vite cache recovery), `code` is post-transform and may
        // carry injected lines from instrumentation or upstream plugins. Read the original file
        // from disk when `moduleId` is a plain path so line numbers stay exact; otherwise drop
        // positions rather than publishing shifted ones.
        let sourceCode = code;
        let stripPositions = false;
        if (!sourceMap) {
            const diskSource = readOriginalDiskSource(moduleId);
            if (diskSource !== undefined) {
                sourceCode = diskSource;
            } else {
                stripPositions = true;
            }
        }

        const collectFromSource = (
            inputCode: string,
            map: unknown,
            dropPositions: boolean,
        ): ModuleUninstrumentedFunction[] => {
            if (!HAS_FUNCTION_SYNTAX.test(inputCode)) {
                return [];
            }
            const result = transformCode({
                code: inputCode,
                filePath: moduleId,
                repositoryRoot: root,
                honorSkipComments: pluginOptions.honorSkipComments,
                functionTypes: pluginOptions.functionTypes,
                namedOnly: pluginOptions.namedOnly,
                decorators: pluginOptions.decorators,
                exceptionReplay: pluginOptions.exceptionReplay,
                hasUndefinedTopLevelThis: getModuleContext?.(moduleId) === 'undefined',
                instrument: false,
                collectSymbols: true,
            });
            let functions = result.uninstrumentedFunctions;
            if (knownReadableIds && knownReadableIds.size > 0) {
                functions = functions.filter((fn) => !knownReadableIds.has(fn.readableId));
            }
            if (dropPositions) {
                return functions.map((fn) => ({ ...fn, start: undefined, end: undefined }));
            }
            if (map && functions.length > 0) {
                functions = mapUninstrumentedPositions(
                    functions,
                    inputCode,
                    map,
                    TRACE_MAPPING_RUNTIME,
                );
            }
            return functions;
        };

        try {
            return collectFromSource(sourceCode, sourceMap, stripPositions);
        } catch (error) {
            if (sourceCode !== code) {
                // Disk file wasn't directly parseable as JS/TS (e.g. a `.vue` SFC); fall back
                // to the transformed module code without positions so we never emit shifted lines.
                try {
                    return collectFromSource(code, undefined, true);
                } catch (fallbackError) {
                    log.debug(`Could not collect cached symbols in ${moduleId}: ${fallbackError}`);
                    return [];
                }
            }
            log.debug(`Could not collect cached symbols in ${moduleId}: ${error}`);
            return [];
        }
    };

    // Vite's dev server doesn't apply Rollup's options, and passes them to `buildStart` as given.
    let isViteBuild = false;
    // Whether the bundler target preserves ES2020 optional chaining (`?.`) without downleveling it.
    let supportsOptionalChaining = true;
    const symbolTable = getSymbolTablePlugin(
        pluginOptions,
        context,
        log,
        shouldCollectSymbols,
        collectCachedModuleSymbols,
    );
    const symbolTableHooks = symbolTable.hooks;
    const mayCollectUninstrumented = symbolTable.mayCollectUninstrumented();
    const nativeInclude = getNativeIncludePatterns(pluginOptions, mayCollectUninstrumented);
    const nativeExclude = mayCollectUninstrumented
        ? getNativeExcludePatterns(pluginOptions.exclude)
        : [...pluginOptions.exclude];

    const instrumentOptions: LiveDebuggerWorkerInitData = {
        honorSkipComments: pluginOptions.honorSkipComments,
        functionTypes: pluginOptions.functionTypes,
        namedOnly: pluginOptions.namedOnly,
        minFunctionSize: pluginOptions.minFunctionSize,
        exportedOnlyDepth: pluginOptions.exportedOnlyDepth,
        decorators: pluginOptions.decorators,
        exceptionReplay: pluginOptions.exceptionReplay,
    };

    const workerCount = Number.isFinite(DD_LD_LIMIT) ? 0 : getTransformWorkerCount();
    const resolvedWorker =
        workerCount > 0 ? resolveWorkerScript(__dirname, WORKER_FILENAME, __filename) : undefined;
    const workerPool = resolvedWorker
        ? acquireSharedWorkerPool<
              LiveDebuggerWorkerInitData,
              LiveDebuggerWorkerTask,
              InstrumentFileResult
          >(
              `live-debugger::${resolvedWorker.workerScriptPath}::${JSON.stringify(instrumentOptions)}::${workerCount}`,
              {
                  workerScriptPath: resolvedWorker.workerScriptPath,
                  pnpPath: resolvedWorker.pnpPath,
                  issuerPath: __filename,
                  initData: instrumentOptions,
                  size: workerCount,
              },
          )
        : undefined;

    const recordResult = (
        result: InstrumentFileResult,
        task: LiveDebuggerWorkerTask,
        buildContext: UnpluginBuildContext,
    ): TransformResult => {
        if (task.instrument) {
            instrumentedCount += result.instrumentedCount;
            totalFunctions += result.totalFunctions;
            failedCount += result.failedCount;
            skippedByCommentCount += result.skippedByCommentCount;
            skippedFileCount += result.skippedFileCount;
            skippedUnsupportedCount += result.skippedUnsupportedCount;

            if (result.totalFunctions > 0) {
                totalFilesWithFunctions++;
            }
        }

        // Webpack and Rspack pass `task.inputMap` so `instrumentFile` already mapped positions.
        // Rollup and Vite expose upstream transforms via `getCombinedSourcemap()` instead.
        let uninstrumentedFunctions = result.uninstrumentedFunctions;
        if (task.collectSymbols && !task.inputMap && uninstrumentedFunctions.length > 0) {
            const combinedMap = getCombinedSourceMap(buildContext);
            if (combinedMap) {
                uninstrumentedFunctions = mapUninstrumentedPositions(
                    uninstrumentedFunctions,
                    task.code,
                    combinedMap,
                    TRACE_MAPPING_RUNTIME,
                );
            }
        }

        if (result.unchanged) {
            if (task.collectSymbols || uninstrumentedFunctions.length > 0) {
                symbolTable.keepModuleSymbols({
                    buildContext,
                    moduleId: task.filePath,
                    readableIds: {},
                    uninstrumentedFunctions,
                    unchanged: true,
                    collectedSymbols: task.collectSymbols,
                });
            }
            return null;
        }

        transformedFileCount++;

        if (result.mapComposeError) {
            log.error(
                `Failed to compose source map for ${task.filePath}: ${result.mapComposeError}`,
                {
                    forward: true,
                },
            );
        }

        const meta = symbolTable.keepModuleSymbols({
            buildContext,
            moduleId: task.filePath,
            readableIds: result.readableIds,
            functionVariables: result.functionVariables,
            uninstrumentedFunctions,
            unchanged: false,
            collectedSymbols: task.collectSymbols,
        });

        // unplugin passes `meta` on to Rollup and Vite, though its type doesn't list it.
        const transformed = {
            code: result.code,
            map: result.map,
            meta,
        };
        return transformed;
    };

    const logTransformError = (task: LiveDebuggerWorkerTask, error: unknown) => {
        if (task.instrument) {
            log.error(`Instrumentation Error in ${task.filePath}: ${error}`, { forward: true });
        } else {
            log.debug(`Could not collect symbols in ${task.filePath}: ${error}`);
        }
    };

    const runInline = (
        task: LiveDebuggerWorkerTask,
        buildContext: UnpluginBuildContext,
    ): TransformResult => {
        try {
            const result = instrumentFile(
                task,
                instrumentOptions,
                remapping,
                TRACE_MAPPING_RUNTIME,
            );
            return recordResult(result, task, buildContext);
        } catch (e) {
            logTransformError(task, e);
            return null;
        }
    };

    return {
        name: PLUGIN_NAME,
        // Enforce when the plugin will be executed.
        // Not supported by Rollup and ESBuild.
        // https://vitejs.dev/guide/api-plugin.html#plugin-ordering
        enforce: 'post',
        transform: {
            filter: {
                id: {
                    include: nativeInclude,
                    exclude: nativeExclude,
                },
            },
            handler(code, id) {
                // Files left unchanged return null rather than `{ code }`: a
                // result without a map makes Rollup and Vite discard the
                // file's existing source map.

                // Enforce all file filters at runtime because unplugin's
                // native filter is not applied in bundler child compilations
                // (e.g., web worker bundles in rspack/webpack).
                const shouldInstrument = shouldInstrumentFile(id);
                const isLimitReached = shouldInstrument && totalFilesWithFunctions >= DD_LD_LIMIT;
                const instrument = shouldInstrument && !isLimitReached;
                const collectSymbols = symbolTable.shouldCollectUninstrumented();

                if (!instrument) {
                    if (!collectSymbols) {
                        return null;
                    }
                    if (!shouldInstrument && !shouldCollectSymbols(id)) {
                        return null;
                    }
                }

                const root = getFunctionIdRoot();
                if (!instrument) {
                    const relativePath = getFunctionIdPath(id, root);
                    if (isOutsideRoot(relativePath)) {
                        return null;
                    }
                }

                const task: LiveDebuggerWorkerTask = {
                    code,
                    filePath: id,
                    repositoryRoot: root,
                    hasUndefinedTopLevelThis: getModuleContext?.(id) === 'undefined',
                    instrument,
                    collectSymbols,
                    supportsOptionalChaining,
                    inputMap: getInputSourceMap(this),
                };

                // Keep the inline branch synchronous (`await`-free) so `DD_LD_LIMIT`
                // stays exact and non-worker builds pay zero Promise overhead.
                if (!workerPool || workerPool.isBroken) {
                    return runInline(task, this);
                }

                // Fast-path before worker serialization for files without function syntax
                // (e.g., barrels, JSON-like exports) or unsupported imports when no symbols are
                // needed.
                if (!HAS_FUNCTION_SYNTAX.test(code)) {
                    if (instrument && containsUnsupportedImports(code)) {
                        skippedFileCount++;
                    }
                    if (collectSymbols) {
                        symbolTable.keepModuleSymbols({
                            buildContext: this,
                            moduleId: id,
                            readableIds: {},
                            uninstrumentedFunctions: [],
                            unchanged: true,
                            collectedSymbols: true,
                        });
                    }
                    return null;
                }

                if (!collectSymbols && containsUnsupportedImports(code)) {
                    if (instrument) {
                        skippedFileCount++;
                    }
                    return null;
                }
                if (
                    !collectSymbols &&
                    pluginOptions.exportedOnlyDepth !== undefined &&
                    !HAS_EXPORT_SYNTAX.test(code)
                ) {
                    return null;
                }

                return workerPool
                    .run(task)
                    .then((result) => recordResult(result, task, this))
                    .catch((e) => {
                        if (e instanceof WorkerTerminatedError) {
                            return null;
                        }
                        if (e instanceof WorkerStartupError) {
                            if (!hasLoggedWorkerFallback) {
                                hasLoggedWorkerFallback = true;
                                log.warn(
                                    `Live Debugger worker failed to start; falling back to inline transforms: ${e.message}`,
                                );
                            }
                            return runInline(task, this);
                        }
                        logTransformError(task, e);
                        return null;
                    });
            },
        },
        ...symbolTableHooks,
        esbuild: {
            ...symbolTableHooks.esbuild,
            setup(build) {
                const optionalChainSupported =
                    build.initialOptions.supported?.['optional-chain'] !== false;
                supportsOptionalChaining =
                    optionalChainSupported &&
                    targetSupportsOptionalChaining(build.initialOptions.target);
                return symbolTableHooks.esbuild?.setup?.(build);
            },
        },
        webpack(compiler) {
            supportsOptionalChaining =
                compiler.options.output?.environment?.optionalChaining !== false;
            // Webpack applies `output.environment` defaults (including browserslist targets) after
            // plugins are applied, before `environment`/`afterEnvironment` hooks fire.
            compiler.hooks.afterEnvironment.tap(PLUGIN_NAME, () => {
                supportsOptionalChaining =
                    compiler.options.output?.environment?.optionalChaining !== false;
            });
            symbolTableHooks.webpack?.(compiler);
        },
        rspack(compiler) {
            supportsOptionalChaining =
                compiler.options.output?.environment?.optionalChaining !== false;
            compiler.hooks.afterEnvironment.tap(PLUGIN_NAME, () => {
                supportsOptionalChaining =
                    compiler.options.output?.environment?.optionalChaining !== false;
            });
            symbolTableHooks.rspack?.(compiler);
        },
        // `buildStart` gets the input options after every plugin's `options` hook has run.
        rollup: {
            ...symbolTableHooks.rollup,
            buildStart(inputOptions) {
                recordModuleContext(inputOptions);
                return callHook(symbolTableHooks.rollup?.buildStart, this, [inputOptions]);
            },
        },
        vite: {
            ...symbolTableHooks.vite,
            configResolved(config) {
                isViteBuild = config.command === 'build';
                const esbuildOptionalChainSupported =
                    config.esbuild === false ||
                    config.esbuild?.supported?.['optional-chain'] !== false;
                supportsOptionalChaining =
                    esbuildOptionalChainSupported &&
                    targetSupportsOptionalChaining(config.build?.target);
                return callHook(symbolTableHooks.vite?.configResolved, this, [config]);
            },
            buildStart(inputOptions) {
                if (isViteBuild) {
                    recordModuleContext(inputOptions);
                } else {
                    // A dev server can reuse the plugin after a build.
                    getModuleContext = undefined;
                }
                return callHook(symbolTableHooks.vite?.buildStart, this, [inputOptions]);
            },
        },
        buildEnd: async () => {
            if (workerPool) {
                await workerPool.release();
            }
            if (totalFunctions > 0) {
                log.info(
                    `Live Debugger: ${instrumentedCount}/${totalFunctions} functions instrumented across ${transformedFileCount}/${totalFilesWithFunctions} files`,
                    {
                        forward: true,
                        context: {
                            failedCount,
                            skippedByCommentCount,
                            skippedFileCount,
                            skippedUnsupportedCount,
                            totalFilesWithFunctions,
                            instrumentedCount,
                            totalFunctions,
                            transformedFileCount,
                        },
                    },
                );
            }
        },
    };
};

export const getPlugins: GetPlugins = ({ options, context }) => {
    const log = context.getLogger(PLUGIN_NAME);
    const validatedOptions = validateOptions(options, log);

    // Inject the build metadata the Datadog Browser Debugger SDK reads.
    // Instrumented code doesn't need a stub for the SDK's runtime globals:
    // it only calls them once the SDK has defined them.
    context.inject({
        type: 'code',
        position: InjectPosition.BEFORE,
        injectIntoAllChunks: true,
        value: getRuntimeBootstrap(validatedOptions),
    });

    return [getLiveDebuggerPlugin(validatedOptions, context)];
};

// The part of Rollup's normalized input options that gives each module's top-level `this`.
// It's `'undefined'` unless the `context` or `moduleContext` option sets it.
type ModuleContextOptions = {
    moduleContext: (id: string) => string;
};

type Hook<This, Args extends unknown[], Result> = (this: This, ...args: Args) => Result;

/**
 * Call a bundler hook, which may be a function or an object with a handler.
 */
function callHook<This, Args extends unknown[], Result>(
    hook: Hook<This, Args, Result> | { handler: Hook<This, Args, Result> } | undefined,
    thisArg: This,
    args: Args,
): Result | undefined {
    if (typeof hook === 'function') {
        return hook.apply(thisArg, args);
    }
    return hook?.handler.apply(thisArg, args);
}

/**
 * Return the source map produced by the previous loader, if any.
 */
function getInputSourceMap(ctx: UnpluginBuildContext): SourceMapInput | undefined {
    const native = ctx.getNativeBuildContext?.();
    return (native as { inputSourceMap?: SourceMapInput })?.inputSourceMap;
}

/**
 * Return Rollup/Vite's combined source map for upstream transforms of the current module, if any.
 */
function getCombinedSourceMap(ctx: UnpluginBuildContext): unknown {
    const getCombined: unknown = Reflect.get(ctx, 'getCombinedSourcemap');
    if (typeof getCombined !== 'function') {
        return undefined;
    }
    try {
        return getCombined.call(ctx);
    } catch {
        return undefined;
    }
}

function readOriginalDiskSource(moduleId: string): string | undefined {
    if (!path.isAbsolute(moduleId) || moduleId.includes('\0') || /[?#]/.test(moduleId)) {
        return undefined;
    }
    try {
        return readFileSync(moduleId);
    } catch {
        return undefined;
    }
}
