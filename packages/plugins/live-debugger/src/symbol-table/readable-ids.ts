// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { BundlerName, PluginOptions } from '@dd/core/types';
import type { UnpluginBuildContext } from 'unplugin';

import { FUNCTION_VARIABLES_KEY, PLUGIN_NAME, READABLE_FUNCTION_IDS_KEY } from '../constants';
import type { ReadableFunctionIds } from '../transform/functionId';
import type { FunctionVariables, FunctionVariablesMap } from '../transform/scopeTracker';

// The `meta` that a transform returns to Rollup and Vite for a module.
export type ReadableIdsMeta = {
    [READABLE_FUNCTION_IDS_KEY]: ReadableFunctionIds;
    [FUNCTION_VARIABLES_KEY]?: FunctionVariablesMap;
};

// A module's `buildInfo` or `meta`, where it keeps its readable IDs.
type ModuleData = Record<string, unknown>;

// What the hooks need from a webpack or Rspack module.
type CompilationModule = { resource?: string; buildInfo?: ModuleData };

// What the hooks need from Rollup's and Vite's plugin context.
type ModuleGraph = {
    getModuleIds: () => IterableIterator<string>;
    getModuleInfo: (moduleId: string) => { meta: ModuleData } | null;
};

type ViteWorkerVariableBucket = {
    variables: Map<string, FunctionVariables>;
    conflicted: Set<string>;
};

declare global {
    // See `viteWorkerReadableIds`, `viteWorkerFunctionVariables`, and
    // `viteWorkerFunctionVariablesByBuild`.
    /* eslint-disable-next-line no-var, vars-on-top */
    var datadogLiveDebuggerViteWorkerReadableIds: Map<string, string> | undefined;
    /* eslint-disable-next-line no-var, vars-on-top */
    var datadogLiveDebuggerViteWorkerFunctionVariables: Map<string, FunctionVariables> | undefined;
    /* eslint-disable-next-line no-var, vars-on-top */
    var datadogLiveDebuggerViteWorkerFunctionVariablesByBuild:
        | WeakMap<object, ViteWorkerVariableBucket>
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

// Per-parent-build worker variable metadata keyed by Vite's resolved parent config object identity
// (`config` on the parent build, `config.mainConfig` on its worker builds), preventing concurrent
// or sequential Vite builds in the same process from contaminating each other's variable layouts.
global.datadogLiveDebuggerViteWorkerFunctionVariablesByBuild ??= new WeakMap<
    object,
    ViteWorkerVariableBucket
>();
const viteWorkerFunctionVariablesByBuild =
    global.datadogLiveDebuggerViteWorkerFunctionVariablesByBuild;

// Fallback map used only when Vite doesn't expose a parent build owner object.
global.datadogLiveDebuggerViteWorkerFunctionVariables ??= new Map<string, FunctionVariables>();
export const viteWorkerFunctionVariables = global.datadogLiveDebuggerViteWorkerFunctionVariables;

const getViteWorkerVariableBucket = (owner: object): ViteWorkerVariableBucket => {
    let bucket = viteWorkerFunctionVariablesByBuild.get(owner);
    if (!bucket) {
        bucket = {
            variables: new Map<string, FunctionVariables>(),
            conflicted: new Set<string>(),
        };
        viteWorkerFunctionVariablesByBuild.set(owner, bucket);
    }
    return bucket;
};

type ReadableIdStoreArgs = {
    bundlerName: BundlerName;
    // Whether this build needs the symbol table, so the readable IDs.
    isTableNeeded: () => boolean;
    // Whether this is a one-off worker build that Vite runs within another build.
    isViteWorkerBuild: () => boolean;
    // Owning parent Vite build config object, when available from `configResolved`.
    getViteBuildOwner?: () => object | undefined;
    // Whether the transform instruments the module with this ID, so the module may keep some.
    isInstrumented: (moduleId: string) => boolean;
};

export type ReadableIdStore = {
    hooks: Required<Pick<PluginOptions, 'webpack' | 'rspack' | 'rollup' | 'vite'>>;
    // Keep a module's readable IDs (and optional variable-name tables) where the bundler caches
    // them with the module's code, and return the `meta` that the transform must return to Rollup
    // and Vite.
    keep: (
        buildContext: UnpluginBuildContext,
        readableIds: ReadableFunctionIds,
        functionVariables?: FunctionVariablesMap,
    ) => ReadableIdsMeta | undefined;
    // The readable ID of each function ID that the build's modules kept.
    getReadableIds: () => ReadonlyMap<string, string>;
    // The parameter/local variable names of each function ID that the build's modules kept.
    getFunctionVariables: () => ReadonlyMap<string, FunctionVariables>;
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

const toStringArray = (value: unknown): string[] | undefined => {
    if (!Array.isArray(value)) {
        return undefined;
    }
    const items: string[] = [];
    for (const item of value) {
        if (typeof item !== 'string' || item.length === 0) {
            return undefined;
        }
        items.push(item);
    }
    return items;
};

const areStringArraysEqual = (a: readonly string[], b: readonly string[]): boolean => {
    if (a.length !== b.length) {
        return false;
    }
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) {
            return false;
        }
    }
    return true;
};

const areFunctionVariablesEqual = (a: FunctionVariables, b: FunctionVariables): boolean =>
    areStringArraysEqual(a.params, b.params) && areStringArraysEqual(a.locals, b.locals);

// Add the variable-name tables that a module kept. Cached data comes from outside, so validate it.
// When `conflicted` is provided and two modules in the same build define the same function ID with
// different parameter/local layouts (e.g. query-string variants), drop the ID and record it in
// `conflicted` so the SDK fails closed rather than mislabeling variables.
// Returns the function IDs that were validated from `functionVariables`.
const addFunctionVariables = (
    target: Map<string, FunctionVariables>,
    functionVariables: unknown,
    conflicted?: Set<string>,
): Set<string> => {
    const updated = new Set<string>();
    if (typeof functionVariables !== 'object' || functionVariables === null) {
        return updated;
    }

    for (const [functionId, rawVariables] of Object.entries(functionVariables)) {
        if (typeof rawVariables !== 'object' || rawVariables === null) {
            continue;
        }
        const params = toStringArray(Reflect.get(rawVariables, 'params'));
        const locals = toStringArray(Reflect.get(rawVariables, 'locals'));
        if (!params || !locals) {
            continue;
        }
        const next: FunctionVariables = { params, locals };
        updated.add(functionId);
        if (conflicted?.has(functionId)) {
            continue;
        }
        const existing = target.get(functionId);
        if (conflicted && existing && !areFunctionVariablesEqual(existing, next)) {
            target.delete(functionId);
            conflicted.add(functionId);
            continue;
        }
        target.set(functionId, next);
    }
    return updated;
};

/**
 * Keep the readable IDs of each module's function IDs where the bundler caches the module, and
 * collect them back at the end of the build, so the symbol table can name the functions of modules
 * that come from a cache:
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
    getViteBuildOwner,
    isInstrumented,
}: ReadableIdStoreArgs): ReadableIdStore => {
    const collectedReadableIds = new Map<string, string>();
    const collectedFunctionVariables = new Map<string, FunctionVariables>();
    const conflictedFunctionVariables = new Set<string>();

    // Runs for each output, which collects the same modules again, and for each Vite environment,
    // which has its own. A Vite worker build collects for the build it runs in, whether or not it
    // needs the table itself.
    const collectGraphModules = (moduleGraph: ModuleGraph) => {
        const isWorkerBuild = isViteWorkerBuild();
        if (!isWorkerBuild && !isTableNeeded()) {
            return;
        }

        const readableIdTarget = isWorkerBuild ? viteWorkerReadableIds : collectedReadableIds;
        const workerOwner = isWorkerBuild ? getViteBuildOwner?.() : undefined;
        const workerBucket = workerOwner ? getViteWorkerVariableBucket(workerOwner) : undefined;
        const variablesTarget = isWorkerBuild
            ? workerBucket?.variables ?? viteWorkerFunctionVariables
            : collectedFunctionVariables;
        const variablesConflicted = isWorkerBuild
            ? workerBucket?.conflicted
            : conflictedFunctionVariables;

        for (const moduleId of moduleGraph.getModuleIds()) {
            const moduleInfo = moduleGraph.getModuleInfo(moduleId);
            const rawReadableIds = moduleInfo?.meta[READABLE_FUNCTION_IDS_KEY];
            addReadableIds(readableIdTarget, rawReadableIds);
            const updatedVariables = addFunctionVariables(
                variablesTarget,
                moduleInfo?.meta[FUNCTION_VARIABLES_KEY],
                variablesConflicted,
            );
            // Remove stale per-function worker variable entries when a rebuilt worker module no
            // longer carries valid variable metadata for a function ID it still defines.
            if (isWorkerBuild && typeof rawReadableIds === 'object' && rawReadableIds !== null) {
                for (const functionId of Object.keys(rawReadableIds)) {
                    if (!updatedVariables.has(functionId)) {
                        variablesTarget.delete(functionId);
                    }
                }
            }
        }
    };

    // On Rspack, reading the `buildInfo` of a module from the persistent cache costs about 35 µs,
    // so only modules that the transform instruments are read. On webpack, it's a plain property.
    // The filter sees the module's own resource, not one that an earlier loader changed.
    const mayKeepReadableIds = (module: CompilationModule) =>
        bundlerName !== 'rspack' ||
        (module.resource !== undefined && isInstrumented(module.resource));

    const collectCompilationModules = (modules: Iterable<CompilationModule>) => {
        for (const module of modules) {
            if (mayKeepReadableIds(module)) {
                addReadableIds(collectedReadableIds, module.buildInfo?.[READABLE_FUNCTION_IDS_KEY]);
                addFunctionVariables(
                    collectedFunctionVariables,
                    module.buildInfo?.[FUNCTION_VARIABLES_KEY],
                    conflictedFunctionVariables,
                );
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
                generateBundle() {
                    collectGraphModules(this);
                },
            },
            vite: {
                generateBundle() {
                    collectGraphModules(this);
                },
            },
        },
        keep(buildContext, readableIds, functionVariables) {
            const hasFunctionVariables =
                functionVariables !== undefined && Object.keys(functionVariables).length > 0;
            if (bundlerName === 'rollup' || bundlerName === 'vite') {
                return hasFunctionVariables
                    ? {
                          [READABLE_FUNCTION_IDS_KEY]: readableIds,
                          [FUNCTION_VARIABLES_KEY]: functionVariables,
                      }
                    : { [READABLE_FUNCTION_IDS_KEY]: readableIds };
            }

            const buildInfo = getLoaderBuildInfo(buildContext);
            if (buildInfo) {
                buildInfo[READABLE_FUNCTION_IDS_KEY] = readableIds;
                if (hasFunctionVariables) {
                    buildInfo[FUNCTION_VARIABLES_KEY] = functionVariables;
                } else {
                    delete buildInfo[FUNCTION_VARIABLES_KEY];
                }
            } else if (isTableNeeded()) {
                addReadableIds(collectedReadableIds, readableIds);
                if (hasFunctionVariables) {
                    addFunctionVariables(
                        collectedFunctionVariables,
                        functionVariables,
                        conflictedFunctionVariables,
                    );
                }
            }
            return undefined;
        },
        getReadableIds() {
            if (bundlerName !== 'vite' || viteWorkerReadableIds.size === 0) {
                return collectedReadableIds;
            }
            const merged = new Map(collectedReadableIds);
            for (const [functionId, readableId] of viteWorkerReadableIds) {
                if (!merged.has(functionId)) {
                    merged.set(functionId, readableId);
                }
            }
            return merged;
        },
        getFunctionVariables() {
            if (bundlerName !== 'vite') {
                return collectedFunctionVariables;
            }
            const workerOwner = getViteBuildOwner?.();
            if (workerOwner) {
                const workerBucket = viteWorkerFunctionVariablesByBuild.get(workerOwner);
                if (
                    !workerBucket ||
                    (workerBucket.variables.size === 0 && workerBucket.conflicted.size === 0)
                ) {
                    return collectedFunctionVariables;
                }
                const merged = new Map(collectedFunctionVariables);
                for (const functionId of workerBucket.conflicted) {
                    merged.delete(functionId);
                }
                for (const [functionId, variables] of workerBucket.variables) {
                    if (
                        conflictedFunctionVariables.has(functionId) ||
                        workerBucket.conflicted.has(functionId)
                    ) {
                        continue;
                    }
                    const existing = merged.get(functionId);
                    if (existing) {
                        if (!areFunctionVariablesEqual(existing, variables)) {
                            merged.delete(functionId);
                        }
                    } else if (!collectedReadableIds.has(functionId)) {
                        merged.set(functionId, variables);
                    }
                }
                return merged;
            }
            if (viteWorkerFunctionVariables.size === 0) {
                return collectedFunctionVariables;
            }
            const merged = new Map(collectedFunctionVariables);
            for (const [functionId, variables] of viteWorkerFunctionVariables) {
                // Without per-build owner identity, never let unscoped worker metadata override
                // functions collected by the current build's own module graph.
                if (
                    !collectedReadableIds.has(functionId) &&
                    !conflictedFunctionVariables.has(functionId) &&
                    !merged.has(functionId)
                ) {
                    merged.set(functionId, variables);
                }
            }
            return merged;
        },
    };
};
