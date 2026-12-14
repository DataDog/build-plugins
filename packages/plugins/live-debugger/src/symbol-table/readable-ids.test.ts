// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { BundlerName } from '@dd/core/types';
import type { UnpluginBuildContext } from 'unplugin';

import { FUNCTION_VARIABLES_KEY, READABLE_FUNCTION_IDS_KEY } from '../constants';
import { hashFunctionId } from '../transform/functionId';

import {
    createReadableIdStore,
    viteWorkerFunctionVariables,
    viteWorkerReadableIds,
} from './readable-ids';

const READABLE_ID = 'app/src/a.js;add';
const FUNCTION_ID = hashFunctionId(READABLE_ID);
const READABLE_IDS = { [FUNCTION_ID]: READABLE_ID };
const FUNCTION_VARIABLES = { [FUNCTION_ID]: { params: ['a', 'b'], locals: ['sum'] } };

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
            isInstrumented: () => true,
        });

        const meta = store.keep(BUILD_CONTEXT, READABLE_IDS);
        const inMemory = [...store.getReadableIds()];

        expect(meta).toEqual(expected.meta);
        expect(inMemory).toEqual(expected.inMemory);
    });

    test('Should give a Vite build the readable IDs that its worker builds collected.', () => {
        const pageStore = createReadableIdStore({
            bundlerName: 'vite',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            isInstrumented: () => true,
        });
        const workerReadableIds = Object.entries(READABLE_IDS);

        // What a worker build's `generateBundle` collects.
        viteWorkerReadableIds.clear();
        for (const [functionId, readableId] of workerReadableIds) {
            viteWorkerReadableIds.set(functionId, readableId);
        }
        const pageReadableIds = [...pageStore.getReadableIds()];
        viteWorkerReadableIds.clear();

        expect(pageReadableIds).toEqual(workerReadableIds);
    });

    test('Should keep and collect function variable-name tables across Rollup, esbuild, and Vite workers.', () => {
        const rollupStore = createReadableIdStore({
            bundlerName: 'rollup',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            isInstrumented: () => true,
        });
        const rollupMeta = rollupStore.keep(BUILD_CONTEXT, READABLE_IDS, FUNCTION_VARIABLES);
        expect(rollupMeta).toEqual({
            [READABLE_FUNCTION_IDS_KEY]: READABLE_IDS,
            [FUNCTION_VARIABLES_KEY]: FUNCTION_VARIABLES,
        });

        const esbuildStore = createReadableIdStore({
            bundlerName: 'esbuild',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            isInstrumented: () => true,
        });
        esbuildStore.keep(BUILD_CONTEXT, READABLE_IDS, FUNCTION_VARIABLES);
        expect([...esbuildStore.getFunctionVariables()]).toEqual(
            Object.entries(FUNCTION_VARIABLES),
        );

        const viteStore = createReadableIdStore({
            bundlerName: 'vite',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            isInstrumented: () => true,
        });
        viteWorkerReadableIds.clear();
        viteWorkerFunctionVariables.clear();
        viteWorkerReadableIds.set(FUNCTION_ID, READABLE_ID);
        viteWorkerFunctionVariables.set(FUNCTION_ID, FUNCTION_VARIABLES[FUNCTION_ID]);
        // Calling getReadableIds() before getFunctionVariables() must not suppress worker variables.
        const pageReadableIds = [...viteStore.getReadableIds()];
        const pageVariables = [...viteStore.getFunctionVariables()];
        viteWorkerReadableIds.clear();
        viteWorkerFunctionVariables.clear();

        expect(pageReadableIds).toEqual(Object.entries(READABLE_IDS));
        expect(pageVariables).toEqual(Object.entries(FUNCTION_VARIABLES));
    });

    const runViteGenerateBundle = (
        store: ReturnType<typeof createReadableIdStore>,
        modules: Record<string, Record<string, unknown>>,
    ) => {
        const generateBundle = store.hooks.vite.generateBundle;
        if (typeof generateBundle !== 'function') {
            throw new Error('Expected vite.generateBundle hook');
        }
        const moduleGraph = {
            getModuleIds: () => Object.keys(modules)[Symbol.iterator](),
            getModuleInfo: (moduleId: string) =>
                modules[moduleId] ? { meta: modules[moduleId] } : null,
        };
        Reflect.apply(generateBundle, moduleGraph, []);
    };

    test('Should not let stale Vite worker variable metadata override current page module metadata.', () => {
        viteWorkerReadableIds.clear();
        viteWorkerFunctionVariables.clear();
        try {
            // Build A: worker instruments `f(oldArg)` with local `oldLocal`.
            const workerStoreA = createReadableIdStore({
                bundlerName: 'vite',
                isTableNeeded: () => false,
                isViteWorkerBuild: () => true,
                isInstrumented: () => true,
            });
            runViteGenerateBundle(workerStoreA, {
                'a.js': {
                    [READABLE_FUNCTION_IDS_KEY]: READABLE_IDS,
                    [FUNCTION_VARIABLES_KEY]: {
                        [FUNCTION_ID]: { params: ['oldArg'], locals: ['oldLocal'] },
                    },
                },
            });

            // Build B: page instruments the same file as `f(newArg)` with no locals.
            const pageStoreB = createReadableIdStore({
                bundlerName: 'vite',
                isTableNeeded: () => true,
                isViteWorkerBuild: () => false,
                isInstrumented: () => true,
            });
            runViteGenerateBundle(pageStoreB, {
                'a.js': {
                    [READABLE_FUNCTION_IDS_KEY]: READABLE_IDS,
                    [FUNCTION_VARIABLES_KEY]: {
                        [FUNCTION_ID]: { params: ['newArg'], locals: [] },
                    },
                },
            });

            expect(pageStoreB.getFunctionVariables().get(FUNCTION_ID)).toEqual({
                params: ['newArg'],
                locals: [],
            });

            // Build C: page has a cached legacy module without variable metadata — still must not
            // inherit stale worker variables from Build A.
            const pageStoreC = createReadableIdStore({
                bundlerName: 'vite',
                isTableNeeded: () => true,
                isViteWorkerBuild: () => false,
                isInstrumented: () => true,
            });
            runViteGenerateBundle(pageStoreC, {
                'a.js': {
                    [READABLE_FUNCTION_IDS_KEY]: READABLE_IDS,
                },
            });
            expect(pageStoreC.getFunctionVariables().get(FUNCTION_ID)).toBeUndefined();

            // Build D: rebuilt worker removes variable metadata for the same function ID.
            const workerStoreD = createReadableIdStore({
                bundlerName: 'vite',
                isTableNeeded: () => false,
                isViteWorkerBuild: () => true,
                isInstrumented: () => true,
            });
            runViteGenerateBundle(workerStoreD, {
                'a.js': {
                    [READABLE_FUNCTION_IDS_KEY]: READABLE_IDS,
                },
            });
            expect(viteWorkerFunctionVariables.has(FUNCTION_ID)).toBe(false);
        } finally {
            viteWorkerReadableIds.clear();
            viteWorkerFunctionVariables.clear();
        }
    });

    test('Should omit variable metadata when module variants define conflicting layouts for the same function ID.', () => {
        const store = createReadableIdStore({
            bundlerName: 'rollup',
            isTableNeeded: () => true,
            isViteWorkerBuild: () => false,
            isInstrumented: () => true,
        });
        const generateBundle = store.hooks.rollup.generateBundle;
        if (typeof generateBundle !== 'function') {
            throw new Error('Expected rollup.generateBundle hook');
        }

        const sharedReadableId = 'src/shared.js;process';
        const sharedFunctionId = hashFunctionId(sharedReadableId);
        const unchangedReadableId = 'src/other.js;keep';
        const unchangedFunctionId = hashFunctionId(unchangedReadableId);
        const modules: Record<string, Record<string, unknown>> = {
            'src/shared.js?variant=secret': {
                [READABLE_FUNCTION_IDS_KEY]: { [sharedFunctionId]: sharedReadableId },
                [FUNCTION_VARIABLES_KEY]: {
                    [sharedFunctionId]: { params: ['password'], locals: ['token'] },
                },
            },
            'src/shared.js?variant=public': {
                [READABLE_FUNCTION_IDS_KEY]: { [sharedFunctionId]: sharedReadableId },
                [FUNCTION_VARIABLES_KEY]: {
                    [sharedFunctionId]: { params: ['label'], locals: ['text'] },
                },
            },
            'src/other.js': {
                [READABLE_FUNCTION_IDS_KEY]: { [unchangedFunctionId]: unchangedReadableId },
                [FUNCTION_VARIABLES_KEY]: {
                    [unchangedFunctionId]: { params: ['x'], locals: ['y'] },
                },
            },
        };
        const moduleGraph = {
            getModuleIds: () => Object.keys(modules)[Symbol.iterator](),
            getModuleInfo: (moduleId: string) =>
                modules[moduleId] ? { meta: modules[moduleId] } : null,
        };

        // Run twice to also verify multi-output re-collection of identical layouts stays intact.
        Reflect.apply(generateBundle, moduleGraph, []);
        Reflect.apply(generateBundle, moduleGraph, []);

        expect(store.getFunctionVariables().get(sharedFunctionId)).toBeUndefined();
        expect(store.getFunctionVariables().get(unchangedFunctionId)).toEqual({
            params: ['x'],
            locals: ['y'],
        });
    });

    test('Should isolate Vite worker variable metadata across concurrent independent parent builds.', () => {
        const ownerA = { root: '/checkout-a' };
        const ownerB = { root: '/checkout-b' };
        const workerReadableId = 'src/worker.js;handle';
        const workerFunctionId = hashFunctionId(workerReadableId);

        viteWorkerReadableIds.clear();
        viteWorkerFunctionVariables.clear();
        try {
            const parentA = createReadableIdStore({
                bundlerName: 'vite',
                isTableNeeded: () => true,
                isViteWorkerBuild: () => false,
                getViteBuildOwner: () => ownerA,
                isInstrumented: () => true,
            });
            const workerA = createReadableIdStore({
                bundlerName: 'vite',
                isTableNeeded: () => false,
                isViteWorkerBuild: () => true,
                getViteBuildOwner: () => ownerA,
                isInstrumented: () => true,
            });
            const parentB = createReadableIdStore({
                bundlerName: 'vite',
                isTableNeeded: () => true,
                isViteWorkerBuild: () => false,
                getViteBuildOwner: () => ownerB,
                isInstrumented: () => true,
            });
            const workerB = createReadableIdStore({
                bundlerName: 'vite',
                isTableNeeded: () => false,
                isViteWorkerBuild: () => true,
                getViteBuildOwner: () => ownerB,
                isInstrumented: () => true,
            });

            // Interleave worker A and worker B before either parent reads its symbol table.
            runViteGenerateBundle(workerA, {
                'src/worker.js': {
                    [READABLE_FUNCTION_IDS_KEY]: { [workerFunctionId]: workerReadableId },
                    [FUNCTION_VARIABLES_KEY]: {
                        [workerFunctionId]: { params: ['password'], locals: ['token'] },
                    },
                },
            });
            runViteGenerateBundle(workerB, {
                'src/worker.js': {
                    [READABLE_FUNCTION_IDS_KEY]: { [workerFunctionId]: workerReadableId },
                    [FUNCTION_VARIABLES_KEY]: {
                        [workerFunctionId]: { params: ['label'], locals: ['text'] },
                    },
                },
            });

            expect(parentA.getFunctionVariables().get(workerFunctionId)).toEqual({
                params: ['password'],
                locals: ['token'],
            });
            expect(parentB.getFunctionVariables().get(workerFunctionId)).toEqual({
                params: ['label'],
                locals: ['text'],
            });
        } finally {
            viteWorkerReadableIds.clear();
            viteWorkerFunctionVariables.clear();
        }
    });

    test('Should omit variable metadata when parent and worker in the same Vite build conflict.', () => {
        const owner = { root: '/checkout-conflict' };
        const crossConflictId = hashFunctionId('src/shared.js;crossConflict');
        const workerInternalConflictId = hashFunctionId('src/shared.js;workerConflict');
        const matchingId = hashFunctionId('src/shared.js;matching');

        viteWorkerReadableIds.clear();
        viteWorkerFunctionVariables.clear();
        try {
            const parent = createReadableIdStore({
                bundlerName: 'vite',
                isTableNeeded: () => true,
                isViteWorkerBuild: () => false,
                getViteBuildOwner: () => owner,
                isInstrumented: () => true,
            });
            const worker = createReadableIdStore({
                bundlerName: 'vite',
                isTableNeeded: () => false,
                isViteWorkerBuild: () => true,
                getViteBuildOwner: () => owner,
                isInstrumented: () => true,
            });

            runViteGenerateBundle(parent, {
                'src/shared.js': {
                    [READABLE_FUNCTION_IDS_KEY]: {
                        [crossConflictId]: 'src/shared.js;crossConflict',
                        [workerInternalConflictId]: 'src/shared.js;workerConflict',
                        [matchingId]: 'src/shared.js;matching',
                    },
                    [FUNCTION_VARIABLES_KEY]: {
                        [crossConflictId]: { params: ['label'], locals: ['text'] },
                        [workerInternalConflictId]: { params: ['label'], locals: [] },
                        [matchingId]: { params: ['a'], locals: ['b'] },
                    },
                },
            });
            runViteGenerateBundle(worker, {
                'src/shared.js?w=1': {
                    [READABLE_FUNCTION_IDS_KEY]: {
                        [crossConflictId]: 'src/shared.js;crossConflict',
                        [workerInternalConflictId]: 'src/shared.js;workerConflict',
                        [matchingId]: 'src/shared.js;matching',
                    },
                    [FUNCTION_VARIABLES_KEY]: {
                        [crossConflictId]: { params: ['password'], locals: ['token'] },
                        [workerInternalConflictId]: { params: ['password'], locals: [] },
                        [matchingId]: { params: ['a'], locals: ['b'] },
                    },
                },
                'src/shared.js?w=2': {
                    [READABLE_FUNCTION_IDS_KEY]: {
                        [workerInternalConflictId]: 'src/shared.js;workerConflict',
                    },
                    [FUNCTION_VARIABLES_KEY]: {
                        [workerInternalConflictId]: { params: ['label'], locals: [] },
                    },
                },
            });

            const merged = parent.getFunctionVariables();
            expect(merged.get(crossConflictId)).toBeUndefined();
            expect(merged.get(workerInternalConflictId)).toBeUndefined();
            expect(merged.get(matchingId)).toEqual({ params: ['a'], locals: ['b'] });
        } finally {
            viteWorkerReadableIds.clear();
            viteWorkerFunctionVariables.clear();
        }
    });
});
