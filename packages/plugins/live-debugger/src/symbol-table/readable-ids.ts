// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { BundlerName, PluginOptions } from '@dd/core/types';
import type { UnpluginBuildContext } from 'unplugin';

import {
    FUNCTION_ID_SEPARATOR,
    PLUGIN_NAME,
    READABLE_FUNCTION_IDS_KEY,
    UNINSTRUMENTED_FUNCTIONS_KEY,
} from '../constants';
import type { ReadableFunctionIds } from '../transform/functionId';

import type { ModuleUninstrumentedFunction, SourcePosition } from './types';

// The `meta` that a transform returns to Rollup and Vite for a module.
export type ModuleSymbolsMeta = {
    [READABLE_FUNCTION_IDS_KEY]?: ReadableFunctionIds;
    [UNINSTRUMENTED_FUNCTIONS_KEY]?: ModuleUninstrumentedFunction[];
};

// A module's `buildInfo` or `meta`, where it keeps its symbol data.
type ModuleData = Record<string, unknown>;

// What the hooks need from a webpack or Rspack module.
type CompilationModule = {
    resource?: string;
    buildInfo?: ModuleData;
    originalSource?: () =>
        | {
              source?: () => unknown;
              map?: () => unknown;
          }
        | null
        | undefined;
};

// What the hooks need from Rollup's and Vite's `generateBundle` bundle map.
type GeneratedBundle = Record<
    string,
    {
        type: string;
        modules?: Record<string, unknown>;
    }
>;

// What the hooks need from Rollup's and Vite's plugin context.
type ModuleGraph = {
    getModuleIds: () => IterableIterator<string>;
    getModuleInfo: (moduleId: string) => {
        meta: ModuleData;
        isIncluded?: boolean | null;
        code?: string | null;
    } | null;
};

declare global {
    // See `viteWorkerReadableIds`.
    /* eslint-disable-next-line no-var, vars-on-top */
    var datadogLiveDebuggerViteWorkerReadableIds: Map<string, string> | undefined;
    // See `viteWorkerUninstrumentedFunctions`.
    /* eslint-disable-next-line no-var, vars-on-top */
    var datadogLiveDebuggerViteWorkerUninstrumentedFunctions:
        | Map<string, ModuleUninstrumentedFunction>
        | undefined;
}

/**
 * The readable IDs of the worker builds that Vite runs within other builds of the process. Vite
 * builds each worker with its own plugin instance, which may not upload symbols, and adds the
 * worker's code to the output of the build that imports it, whose symbols must name the worker's
 * functions. A function ID always stands for the same readable ID, so builds can't disagree. It's
 * a global, so the page's and the worker's plugins share it even when they load different builds
 * of the package, such as its ESM and CommonJS builds.
 */
global.datadogLiveDebuggerViteWorkerReadableIds ??= new Map<string, string>();
export const viteWorkerReadableIds = global.datadogLiveDebuggerViteWorkerReadableIds;

/**
 * Uninstrumented functions collected by Vite worker builds in the process, shared with the page
 * build alongside `viteWorkerReadableIds`.
 */
global.datadogLiveDebuggerViteWorkerUninstrumentedFunctions ??= new Map<
    string,
    ModuleUninstrumentedFunction
>();
export const viteWorkerUninstrumentedFunctions =
    global.datadogLiveDebuggerViteWorkerUninstrumentedFunctions;

export type CollectCachedModuleSymbols = (
    moduleId: string,
    code: string,
    sourceMap?: unknown,
    knownReadableIds?: ReadonlySet<string>,
) => ModuleUninstrumentedFunction[];

type ReadableIdStoreArgs = {
    bundlerName: BundlerName;
    // Whether this build needs the symbol table, so the module symbol data.
    isTableNeeded: () => boolean;
    // Whether this is a one-off worker build that Vite runs within another build.
    isViteWorkerBuild: () => boolean;
    // Whether the transform may collect symbols for the module with this ID.
    mayCollectSymbols: (moduleId: string) => boolean;
    // Fallback for cached modules built when symbol collection was disabled.
    collectCachedModuleSymbols?: CollectCachedModuleSymbols;
};

export type KeepModuleSymbolsArgs = {
    buildContext: UnpluginBuildContext;
    moduleId: string;
    readableIds: ReadableFunctionIds;
    uninstrumentedFunctions: readonly ModuleUninstrumentedFunction[];
    unchanged: boolean;
    // Whether uninstrumented symbols were collected for this module (marks completeness even when empty).
    collectedSymbols?: boolean;
};

export type ReadableIdStore = {
    hooks: Required<Pick<PluginOptions, 'webpack' | 'rspack' | 'rollup' | 'vite'>>;
    // Keep a module's readable IDs and uninstrumented functions where the bundler caches them with
    // the module's code, and return the `meta` that a changed transform must return to Rollup/Vite.
    keep: (args: KeepModuleSymbolsArgs) => ModuleSymbolsMeta | undefined;
    // The readable ID of each function ID that the build's modules kept.
    getReadableIds: () => ReadonlyMap<string, string>;
    // The uninstrumented functions that the build's modules kept.
    getUninstrumentedFunctions: () => ModuleUninstrumentedFunction[];
    // Source files already verified as emitted by Rollup/Vite chunks (including Vite workers and
    // query-string modules that build-report omits from `output.inputs`).
    getTrustedUninstrumentedFiles: () => ReadonlySet<string>;
};

// The `buildInfo` of the module that a webpack or Rspack loader is building.
const getLoaderBuildInfo = (buildContext: UnpluginBuildContext): ModuleData | undefined => {
    const nativeContext = buildContext.getNativeBuildContext?.();
    if (nativeContext?.framework !== 'webpack' && nativeContext?.framework !== 'rspack') {
        return undefined;
    }

    // Loaders only reach the module they build through `_module`, which both bundlers support.
    // eslint-disable-next-line no-underscore-dangle
    return nativeContext.loaderContext?._module?.buildInfo;
};

// Attach metadata directly to Rollup/Vite's module info when `transform` leaves the module
// unchanged and returns `null`. Rollup's cache persists mutations to `moduleInfo.meta`.
const setRollupModuleMeta = (
    buildContext: UnpluginBuildContext,
    moduleId: string,
    key: string,
    value: unknown,
): boolean => {
    const getModuleInfo: unknown = Reflect.get(buildContext, 'getModuleInfo');
    if (typeof getModuleInfo !== 'function') {
        return false;
    }
    const moduleInfo: unknown = getModuleInfo.call(buildContext, moduleId);
    if (typeof moduleInfo !== 'object' || moduleInfo === null) {
        return false;
    }
    const meta: unknown = Reflect.get(moduleInfo, 'meta');
    if (typeof meta !== 'object' || meta === null) {
        return false;
    }
    return Reflect.set(meta, key, value);
};

// Add the readable IDs that a module kept. Cached data comes from outside, so check its shape.
const addReadableIds = (target: Map<string, string>, readableIds: unknown) => {
    if (typeof readableIds !== 'object' || readableIds === null) {
        return;
    }

    for (const [functionId, readableId] of Object.entries(readableIds)) {
        if (typeof readableId === 'string') {
            target.set(functionId, readableId);
        }
    }
};

const isSourcePosition = (value: unknown): value is SourcePosition => {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const line: unknown = Reflect.get(value, 'line');
    const column: unknown = Reflect.get(value, 'column');
    return typeof line === 'number' && typeof column === 'number';
};

const parseModuleUninstrumentedFunction = (
    value: unknown,
): ModuleUninstrumentedFunction | undefined => {
    if (typeof value !== 'object' || value === null) {
        return undefined;
    }
    const readableId: unknown = Reflect.get(value, 'readableId');
    if (typeof readableId !== 'string') {
        return undefined;
    }
    const rawStart: unknown = Reflect.get(value, 'start');
    const rawEnd: unknown = Reflect.get(value, 'end');
    const rawParentReadableId: unknown = Reflect.get(value, 'parentReadableId');
    const hasValidRange = isSourcePosition(rawStart) && isSourcePosition(rawEnd);

    return {
        readableId,
        start: hasValidRange ? { line: rawStart.line, column: rawStart.column } : undefined,
        end: hasValidRange ? { line: rawEnd.line, column: rawEnd.column } : undefined,
        parentReadableId: typeof rawParentReadableId === 'string' ? rawParentReadableId : undefined,
    };
};

const getUninstrumentedDedupeKey = (fn: ModuleUninstrumentedFunction): string => {
    const startKey = fn.start ? `${fn.start.line}:${fn.start.column}` : '';
    const endKey = fn.end ? `${fn.end.line}:${fn.end.column}` : '';
    return [fn.readableId, startKey, endKey, fn.parentReadableId ?? ''].join('\0');
};

// Add the uninstrumented functions that a module kept. Cached data comes from outside, so validate
// its shape before storing it.
const addUninstrumentedFunctions = (
    target: Map<string, ModuleUninstrumentedFunction>,
    rawFunctions: unknown,
    trustedFiles?: Set<string>,
) => {
    if (!Array.isArray(rawFunctions)) {
        return;
    }

    for (const rawFunction of rawFunctions) {
        const parsed = parseModuleUninstrumentedFunction(rawFunction);
        if (parsed) {
            const key = getUninstrumentedDedupeKey(parsed);
            target.set(key, parsed);
            if (trustedFiles) {
                const separatorIndex = parsed.readableId.indexOf(FUNCTION_ID_SEPARATOR);
                if (separatorIndex > 0) {
                    trustedFiles.add(parsed.readableId.slice(0, separatorIndex));
                }
            }
        }
    }
};

const getKnownReadableIds = (readableIds: unknown): ReadonlySet<string> | undefined => {
    if (typeof readableIds !== 'object' || readableIds === null) {
        return undefined;
    }
    const known = new Set<string>();
    for (const value of Object.values(readableIds)) {
        if (typeof value === 'string') {
            known.add(value);
        }
    }
    return known.size > 0 ? known : undefined;
};

const getEmittedModuleIds = (bundle: GeneratedBundle | undefined): Set<string> | undefined => {
    if (!bundle) {
        return undefined;
    }
    const emitted = new Set<string>();
    for (const output of Object.values(bundle)) {
        if (output.type === 'chunk' && output.modules) {
            for (const moduleId of Object.keys(output.modules)) {
                emitted.add(moduleId);
            }
        }
    }
    return emitted;
};

/**
 * Keep each module's readable IDs and uninstrumented functions where the bundler caches the
 * module, and collect them back at the end of the build, so the symbol table includes functions of
 * modules that come from a cache:
 *
 * - webpack and Rspack keep them in the module's `buildInfo`, which their persistent caches store.
 *   Every compilation reports its modules once they're built, including child compilations, such
 *   as those of html-webpack-plugin or worker-loader.
 * - Rollup and Vite keep them in the module's `meta`, which Rollup's `cache` stores. They're
 *   collected when the bundle is generated: a `buildEnd` hook for these bundlers would replace the
 *   plugin's own. Vite's worker builds also share them with the build they run in.
 * - esbuild has no persistent cache, and its transforms have no module to keep them with, so they
 *   go straight to memory.
 *
 * Modules keep them even in builds that don't need the symbol table, because a later build can
 * reuse their cache. Only builds that need it collect them.
 */
export const createReadableIdStore = ({
    bundlerName,
    isTableNeeded,
    isViteWorkerBuild,
    mayCollectSymbols,
    collectCachedModuleSymbols,
}: ReadableIdStoreArgs): ReadableIdStore => {
    const collectedReadableIds = new Map<string, string>();
    const collectedUninstrumentedFunctions = new Map<string, ModuleUninstrumentedFunction>();
    const trustedUninstrumentedFiles = new Set<string>();

    // Runs for each output, which collects the same modules again, and for each Vite environment,
    // which has its own. A Vite worker build collects for the build it runs in, whether or not it
    // needs the table itself.
    const collectGraphModules = (moduleGraph: ModuleGraph, bundle?: GeneratedBundle) => {
        const isWorkerBuild = isViteWorkerBuild();
        if (!isWorkerBuild && !isTableNeeded()) {
            return;
        }

        const emittedModuleIds = getEmittedModuleIds(bundle);
        const readableTarget = isWorkerBuild ? viteWorkerReadableIds : collectedReadableIds;
        const uninstrumentedTarget = isWorkerBuild
            ? viteWorkerUninstrumentedFunctions
            : collectedUninstrumentedFunctions;
        const trustedTarget =
            !isWorkerBuild && emittedModuleIds ? trustedUninstrumentedFiles : undefined;

        for (const moduleId of moduleGraph.getModuleIds()) {
            const moduleInfo = moduleGraph.getModuleInfo(moduleId);
            if (!moduleInfo || moduleInfo.isIncluded === false) {
                continue;
            }
            addReadableIds(readableTarget, moduleInfo.meta[READABLE_FUNCTION_IDS_KEY]);
            if (emittedModuleIds && !emittedModuleIds.has(moduleId)) {
                continue;
            }
            if (UNINSTRUMENTED_FUNCTIONS_KEY in moduleInfo.meta) {
                addUninstrumentedFunctions(
                    uninstrumentedTarget,
                    moduleInfo.meta[UNINSTRUMENTED_FUNCTIONS_KEY],
                    trustedTarget,
                );
            } else if (
                collectCachedModuleSymbols &&
                mayCollectSymbols(moduleId) &&
                typeof moduleInfo.code === 'string'
            ) {
                const knownReadableIds = getKnownReadableIds(
                    moduleInfo.meta[READABLE_FUNCTION_IDS_KEY],
                );
                const recovered = collectCachedModuleSymbols(
                    moduleId,
                    moduleInfo.code,
                    undefined,
                    knownReadableIds,
                );
                moduleInfo.meta[UNINSTRUMENTED_FUNCTIONS_KEY] = recovered;
                addUninstrumentedFunctions(uninstrumentedTarget, recovered, trustedTarget);
            }
        }
    };

    // On Rspack, reading the `buildInfo` of a module from the persistent cache costs about 35 µs,
    // so only modules that the transform may collect symbols from are read. On webpack, it's a
    // plain property. The filter sees the module's own resource, not one an earlier loader changed.
    const mayKeepModuleSymbols = (module: CompilationModule) =>
        bundlerName !== 'rspack' ||
        (module.resource !== undefined && mayCollectSymbols(module.resource));

    const collectCompilationModules = (modules: Iterable<CompilationModule>) => {
        for (const module of modules) {
            if (!mayKeepModuleSymbols(module)) {
                continue;
            }
            const buildInfo = module.buildInfo;
            if (!buildInfo) {
                continue;
            }
            addReadableIds(collectedReadableIds, buildInfo[READABLE_FUNCTION_IDS_KEY]);
            if (UNINSTRUMENTED_FUNCTIONS_KEY in buildInfo) {
                addUninstrumentedFunctions(
                    collectedUninstrumentedFunctions,
                    buildInfo[UNINSTRUMENTED_FUNCTIONS_KEY],
                );
            } else if (
                collectCachedModuleSymbols &&
                module.resource !== undefined &&
                mayCollectSymbols(module.resource)
            ) {
                const originalSource = module.originalSource?.();
                const rawSource = originalSource?.source?.();
                if (typeof rawSource === 'string') {
                    const knownReadableIds = getKnownReadableIds(
                        buildInfo[READABLE_FUNCTION_IDS_KEY],
                    );
                    const rawMap = originalSource?.map?.();
                    const recovered = collectCachedModuleSymbols(
                        module.resource,
                        rawSource,
                        rawMap,
                        knownReadableIds,
                    );
                    buildInfo[UNINSTRUMENTED_FUNCTIONS_KEY] = recovered;
                    addUninstrumentedFunctions(collectedUninstrumentedFunctions, recovered);
                }
            }
        }
    };

    return {
        hooks: {
            // Both bundlers set `watchMode` before the first compilation, so builds that don't
            // need the table don't tap `finishModules`, which costs Rspack a pass over the modules.
            webpack(compiler) {
                compiler.hooks.compilation.tap(PLUGIN_NAME, (compilation) => {
                    if (isTableNeeded()) {
                        compilation.hooks.finishModules.tap(PLUGIN_NAME, collectCompilationModules);
                    }
                });
            },
            rspack(compiler) {
                compiler.hooks.compilation.tap(PLUGIN_NAME, (compilation) => {
                    if (isTableNeeded()) {
                        compilation.hooks.finishModules.tap(PLUGIN_NAME, collectCompilationModules);
                    }
                });
            },
            rollup: {
                generateBundle(_options, bundle) {
                    collectGraphModules(this, bundle);
                },
            },
            vite: {
                configResolved(config) {
                    // Scope worker uninstrumented symbols to the current page build so earlier
                    // builds in the same process never leak into later ones.
                    if (!config.isWorker) {
                        viteWorkerUninstrumentedFunctions.clear();
                    }
                },
                generateBundle(_options, bundle) {
                    collectGraphModules(this, bundle);
                },
            },
        },
        keep({
            buildContext,
            moduleId,
            readableIds,
            uninstrumentedFunctions,
            unchanged,
            collectedSymbols = true,
        }) {
            const hasReadableIds = Object.keys(readableIds).length > 0;
            const hasUninstrumented = uninstrumentedFunctions.length > 0;
            const shouldRecordUninstrumented = collectedSymbols || hasUninstrumented;
            if (!hasReadableIds && !shouldRecordUninstrumented) {
                return undefined;
            }

            if (bundlerName === 'rollup' || bundlerName === 'vite') {
                if (unchanged) {
                    const stored =
                        shouldRecordUninstrumented &&
                        setRollupModuleMeta(buildContext, moduleId, UNINSTRUMENTED_FUNCTIONS_KEY, [
                            ...uninstrumentedFunctions,
                        ]);
                    if (!stored && hasUninstrumented) {
                        if (isViteWorkerBuild()) {
                            addUninstrumentedFunctions(
                                viteWorkerUninstrumentedFunctions,
                                uninstrumentedFunctions,
                            );
                        } else if (isTableNeeded()) {
                            addUninstrumentedFunctions(
                                collectedUninstrumentedFunctions,
                                uninstrumentedFunctions,
                            );
                        }
                    }
                    return undefined;
                }

                const meta: ModuleSymbolsMeta = {};
                if (hasReadableIds) {
                    meta[READABLE_FUNCTION_IDS_KEY] = readableIds;
                }
                if (shouldRecordUninstrumented) {
                    meta[UNINSTRUMENTED_FUNCTIONS_KEY] = [...uninstrumentedFunctions];
                }
                return meta;
            }

            const buildInfo = getLoaderBuildInfo(buildContext);
            if (buildInfo) {
                if (hasReadableIds) {
                    buildInfo[READABLE_FUNCTION_IDS_KEY] = readableIds;
                }
                if (shouldRecordUninstrumented) {
                    buildInfo[UNINSTRUMENTED_FUNCTIONS_KEY] = [...uninstrumentedFunctions];
                }
            } else if (isTableNeeded()) {
                if (hasReadableIds) {
                    addReadableIds(collectedReadableIds, readableIds);
                }
                if (hasUninstrumented) {
                    addUninstrumentedFunctions(
                        collectedUninstrumentedFunctions,
                        uninstrumentedFunctions,
                    );
                }
            }
            return undefined;
        },
        getReadableIds() {
            if (bundlerName === 'vite') {
                for (const [functionId, readableId] of viteWorkerReadableIds) {
                    collectedReadableIds.set(functionId, readableId);
                }
            }
            return collectedReadableIds;
        },
        getUninstrumentedFunctions() {
            if (bundlerName === 'vite') {
                for (const [key, fn] of viteWorkerUninstrumentedFunctions) {
                    collectedUninstrumentedFunctions.set(key, fn);
                    const separatorIndex = fn.readableId.indexOf(FUNCTION_ID_SEPARATOR);
                    if (separatorIndex > 0) {
                        trustedUninstrumentedFiles.add(fn.readableId.slice(0, separatorIndex));
                    }
                }
                viteWorkerUninstrumentedFunctions.clear();
            }
            return [...collectedUninstrumentedFunctions.values()];
        },
        getTrustedUninstrumentedFiles() {
            return trustedUninstrumentedFiles;
        },
    };
};
