// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { BundlerName } from '@dd/core/types';
import type { UnpluginBuildContext } from 'unplugin';

import { READABLE_FUNCTION_IDS_KEY, UNINSTRUMENTED_FUNCTIONS_KEY } from '../constants';
import { hashFunctionId } from '../transform/functionId';

import {
    createReadableIdStore,
    viteWorkerReadableIds,
    viteWorkerUninstrumentedFunctions,
} from './readable-ids';
import type { ModuleUninstrumentedFunction } from './types';

const MODULE_ID = '/repo/app/src/a.js';
const READABLE_ID = 'app/src/a.js;add';
const READABLE_IDS = { [hashFunctionId(READABLE_ID)]: READABLE_ID };
const UNINSTRUMENTED_FUNCTION: ModuleUninstrumentedFunction = {
    readableId: 'app/src/a.js;gen',
    start: { line: 5, column: 20 },
    end: { line: 7, column: 1 },
    parentReadableId: undefined,
};
const UNINSTRUMENTED_FUNCTIONS = [UNINSTRUMENTED_FUNCTION];

// The build context of a transform that has no module to keep the readable IDs with.
const BUILD_CONTEXT: UnpluginBuildContext = {
    addWatchFile: jest.fn(),
    emitFile: jest.fn(),
    getWatchFiles: () => [],
    parse: jest.fn(),
};

describe('createReadableIdStore', () => {
    const cases: {
        description: string;
        bundlerName: BundlerName;
        isTableNeeded: boolean;
        expected: { meta: object | undefined; inMemory: [string, string][] };
    }[] = [
        {
            description: 'return them as meta for Rollup',
            bundlerName: 'rollup',
            isTableNeeded: true,
            expected: { meta: { [READABLE_FUNCTION_IDS_KEY]: READABLE_IDS }, inMemory: [] },
        },
        {
            description: 'return them as meta for Vite, even when the build does not need them',
            bundlerName: 'vite',
            isTableNeeded: false,
            expected: { meta: { [READABLE_FUNCTION_IDS_KEY]: READABLE_IDS }, inMemory: [] },
        },
        {
            description: 'keep them in memory for esbuild',
            bundlerName: 'esbuild',
            isTableNeeded: true,
            expected: { meta: undefined, inMemory: Object.entries(READABLE_IDS) },
        },
        {
            description: 'not keep them in memory when the build does not need them',
            bundlerName: 'esbuild',
            isTableNeeded: false,
            expected: { meta: undefined, inMemory: [] },
        },
        {
            description: 'keep them in memory for webpack transforms without a module',
            bundlerName: 'webpack',
            isTableNeeded: true,
            expected: { meta: undefined, inMemory: Object.entries(READABLE_IDS) },
        },
    ];

    test.each(cases)('Should $description.', ({ bundlerName, isTableNeeded, expected }) => {
        const store = createReadableIdStore({
            bundlerName,
            isTableNeeded: () => isTableNeeded,
            isViteWorkerBuild: () => false,
            mayCollectSymbols: () => true,
        });

        const meta = store.keep({
            buildContext: BUILD_CONTEXT,
            moduleId: MODULE_ID,
            readableIds: READABLE_IDS,
            uninstrumentedFunctions: [],
            unchanged: false,
            collectedSymbols: false,
        });
        const inMemory = [...store.getReadableIds()];

        expect(meta).toEqual(expected.meta);
        expect(inMemory).toEqual(expected.inMemory);
    });

    test('Should include uninstrumented functions in Rollup meta for changed modules.', () => {
        const store = createReadableIdStore({
            bundlerName: 'rollup',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            mayCollectSymbols: () => true,
        });

        const meta = store.keep({
            buildContext: BUILD_CONTEXT,
            moduleId: MODULE_ID,
            readableIds: READABLE_IDS,
            uninstrumentedFunctions: UNINSTRUMENTED_FUNCTIONS,
            unchanged: false,
        });

        expect(meta).toEqual({
            [READABLE_FUNCTION_IDS_KEY]: READABLE_IDS,
            [UNINSTRUMENTED_FUNCTIONS_KEY]: UNINSTRUMENTED_FUNCTIONS,
        });
    });

    test('Should attach uninstrumented functions to moduleInfo.meta for unchanged Rollup modules.', () => {
        const store = createReadableIdStore({
            bundlerName: 'rollup',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            mayCollectSymbols: () => true,
        });
        const moduleMeta: Record<string, unknown> = {};
        const rollupContext = {
            ...BUILD_CONTEXT,
            getModuleInfo: (id: string) => (id === MODULE_ID ? { meta: moduleMeta } : null),
        };

        const meta = store.keep({
            buildContext: rollupContext,
            moduleId: MODULE_ID,
            readableIds: {},
            uninstrumentedFunctions: UNINSTRUMENTED_FUNCTIONS,
            unchanged: true,
        });

        expect(meta).toBeUndefined();
        expect(moduleMeta[UNINSTRUMENTED_FUNCTIONS_KEY]).toEqual(UNINSTRUMENTED_FUNCTIONS);
    });

    test('Should keep uninstrumented functions in memory for esbuild when the table is needed.', () => {
        const store = createReadableIdStore({
            bundlerName: 'esbuild',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            mayCollectSymbols: () => true,
        });

        store.keep({
            buildContext: BUILD_CONTEXT,
            moduleId: MODULE_ID,
            readableIds: {},
            uninstrumentedFunctions: UNINSTRUMENTED_FUNCTIONS,
            unchanged: true,
        });

        expect(store.getUninstrumentedFunctions()).toEqual(UNINSTRUMENTED_FUNCTIONS);
    });

    test('Should give a Vite build the readable IDs and uninstrumented functions that its worker builds collected.', () => {
        const pageStore = createReadableIdStore({
            bundlerName: 'vite',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            mayCollectSymbols: () => true,
        });
        const workerReadableIds = Object.entries(READABLE_IDS);

        // What a worker build's `generateBundle` collects.
        viteWorkerReadableIds.clear();
        viteWorkerUninstrumentedFunctions.clear();
        for (const [functionId, readableId] of workerReadableIds) {
            viteWorkerReadableIds.set(functionId, readableId);
        }
        viteWorkerUninstrumentedFunctions.set('worker-key', UNINSTRUMENTED_FUNCTION);

        const pageReadableIds = [...pageStore.getReadableIds()];
        const pageUninstrumented = pageStore.getUninstrumentedFunctions();
        viteWorkerReadableIds.clear();
        viteWorkerUninstrumentedFunctions.clear();

        expect(pageReadableIds).toEqual(workerReadableIds);
        expect(pageUninstrumented).toEqual(UNINSTRUMENTED_FUNCTIONS);
        // Draining clears the shared map so later Vite builds without workers don't inherit it.
        expect(viteWorkerUninstrumentedFunctions.size).toBe(0);
    });

    test('Should clear stale Vite worker uninstrumented functions when a new page build resolves its config.', () => {
        const store = createReadableIdStore({
            bundlerName: 'vite',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            mayCollectSymbols: () => true,
        });
        viteWorkerUninstrumentedFunctions.set('stale-worker-key', UNINSTRUMENTED_FUNCTION);

        const configResolved = store.hooks.vite.configResolved;
        if (typeof configResolved !== 'function') {
            throw new Error('Expected a vite configResolved hook.');
        }

        // Worker config must not wipe symbols collected by sibling workers.
        Reflect.apply(configResolved, {}, [{ isWorker: true }]);
        expect(viteWorkerUninstrumentedFunctions.size).toBe(1);

        // Page config resets the shared worker bucket for the new build.
        Reflect.apply(configResolved, {}, [{ isWorker: false }]);
        expect(viteWorkerUninstrumentedFunctions.size).toBe(0);
    });

    test('Should skip tree-shaken Rollup modules and recover cached modules missing the completeness marker.', () => {
        const recoveredFunction = {
            readableId: 'app/src/cached.js;recovered',
            start: { line: 1, column: 20 },
            end: { line: 3, column: 0 },
            parentReadableId: undefined,
        };
        const collectCachedModuleSymbols = jest.fn(() => [recoveredFunction]);
        const store = createReadableIdStore({
            bundlerName: 'rollup',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            mayCollectSymbols: () => true,
            collectCachedModuleSymbols,
        });

        const includedMeta: Record<string, unknown> = {
            [UNINSTRUMENTED_FUNCTIONS_KEY]: [],
        };
        const cachedMeta: Record<string, unknown> = {};
        const deadMeta: Record<string, unknown> = {
            [UNINSTRUMENTED_FUNCTIONS_KEY]: [UNINSTRUMENTED_FUNCTION],
        };
        const moduleGraph = {
            getModuleIds: () => ['/repo/included.js', '/repo/cached.js', '/repo/dead.js'].values(),
            getModuleInfo: (id: string) => {
                if (id === '/repo/included.js') {
                    return { meta: includedMeta, isIncluded: true, code: 'export function a() {}' };
                }
                if (id === '/repo/cached.js') {
                    return {
                        meta: cachedMeta,
                        isIncluded: true,
                        code: 'export function recovered() {}',
                    };
                }
                return { meta: deadMeta, isIncluded: false, code: 'export function dead() {}' };
            },
        };
        const bundle = {
            'main.js': {
                type: 'chunk',
                modules: {
                    '/repo/included.js': {},
                    '/repo/cached.js': {},
                },
            },
        };

        const generateBundle = store.hooks.rollup.generateBundle;
        if (typeof generateBundle !== 'function') {
            throw new Error('Expected a rollup generateBundle hook.');
        }
        Reflect.apply(generateBundle, moduleGraph, [{}, bundle, true]);

        // Only `/repo/cached.js` lacked UNINSTRUMENTED_FUNCTIONS_KEY; `/repo/included.js` already
        // had the empty completeness marker `[]`, and `/repo/dead.js` was tree-shaken.
        expect(collectCachedModuleSymbols).toHaveBeenCalledTimes(1);
        expect(collectCachedModuleSymbols).toHaveBeenCalledWith(
            '/repo/cached.js',
            'export function recovered() {}',
            undefined,
            undefined,
        );
        expect(store.getUninstrumentedFunctions()).toEqual([recoveredFunction]);
        expect(store.getTrustedUninstrumentedFiles().has('app/src/cached.js')).toBe(true);
    });
});
