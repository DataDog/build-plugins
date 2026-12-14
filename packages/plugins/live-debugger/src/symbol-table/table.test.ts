// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { hashFunctionId } from '../transform/functionId';

import { serializeSymbolTable } from './serialize';
import { buildSymbolTable } from './table';
import type { ChunkFunction, ChunkFunctions, ModuleUninstrumentedFunction } from './types';

const DEBUG_ID_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEBUG_ID_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
// A function ID that no module kept a readable ID for.
const UNNAMED_FUNCTION_ID = 'unnamed00000';

// The readable ID of each function ID that the tests' modules kept.
const READABLE_IDS = new Map<string, string>();

const getFunction = (
    readableId: string | undefined,
    lines: [number, number] | undefined,
    parentIndex?: number,
): ChunkFunction => {
    let functionId = UNNAMED_FUNCTION_ID;
    if (readableId !== undefined) {
        functionId = hashFunctionId(readableId);
        READABLE_IDS.set(functionId, readableId);
    }

    return {
        functionId,
        parentIndex,
        start: lines ? { line: lines[0], column: 0 } : undefined,
        end: lines ? { line: lines[1], column: 0 } : undefined,
    };
};

const toReadableId = (functionId: string | undefined) =>
    functionId ? READABLE_IDS.get(functionId) ?? functionId : undefined;

const getUninstrumented = (
    readableId: string,
    lines: [number, number] | undefined,
    parentReadableId?: string,
): ModuleUninstrumentedFunction => ({
    readableId,
    start: lines ? { line: lines[0], column: 0 } : undefined,
    end: lines ? { line: lines[1], column: 0 } : undefined,
    parentReadableId,
});

// A function that a version of the plugin from before the hashes instrumented.
const getLegacyFunction = (readableId: string, lines: [number, number]): ChunkFunction => ({
    functionId: readableId,
    parentIndex: undefined,
    start: { line: lines[0], column: 0 },
    end: { line: lines[1], column: 0 },
});

const getChunk = (
    debugId: string | undefined,
    functions: ChunkFunction[],
    filepath = 'out.js',
): ChunkFunctions => ({ filepath, debugId, functions });

describe('buildSymbolTable', () => {
    const cases = [
        {
            description: 'list the same function once when several chunks contain it',
            chunks: [
                getChunk(DEBUG_ID_A, [getFunction('app/src/a.js;add', [1, 3])]),
                getChunk(DEBUG_ID_B, [getFunction('app/src/a.js;add', [1, 3])]),
            ],
            expected: { functionIds: ['app/src/a.js;add'] },
        },
        {
            // Modules of the same file with different queries can share IDs.
            description: 'keep functions that share an ID at different places',
            chunks: [
                getChunk(DEBUG_ID_A, [
                    getFunction('app/src/a.js;render', [1, 3]),
                    getFunction('app/src/a.js;render', [5, 7]),
                ]),
            ],
            expected: { functionIds: ['app/src/a.js;render', 'app/src/a.js;render'] },
        },
        {
            description: 'leave out functions outside the repository and invalid IDs',
            chunks: [
                getChunk(DEBUG_ID_A, [
                    getFunction('../shared/a.js;outside', [1, 3]),
                    getFunction('/elsewhere/a.js;absolute', [1, 3]),
                    getFunction('no-separator', [1, 3]),
                    getFunction('app/src/a.js;inside', [1, 3]),
                ]),
            ],
            expected: {
                functionIds: ['app/src/a.js;inside'],
                outsideModulePaths: ['../shared/a.js', '/elsewhere/a.js'],
                invalidReadableIds: ['no-separator'],
            },
        },
        {
            // For instance because a bundler cache dropped the module's readable IDs.
            description: 'leave out functions without a readable ID',
            chunks: [
                getChunk(DEBUG_ID_A, [
                    getFunction(undefined, [1, 9]),
                    getFunction('app/src/a.js;inner', [2, 4], 0),
                ]),
                getChunk(DEBUG_ID_B, [getFunction(undefined, [1, 9])]),
            ],
            expected: {
                functionIds: ['app/src/a.js;inner'],
                unnamedFunctionIds: [UNNAMED_FUNCTION_ID],
            },
        },
        {
            // A cache can return modules that a version of the plugin from before the hashes built.
            description: 'name functions whose ID is still a readable ID',
            chunks: [
                getChunk(DEBUG_ID_A, [
                    getLegacyFunction('app/src/a.js;legacy', [1, 3]),
                    getFunction('app/src/a.js;hashed', [5, 7]),
                ]),
            ],
            expected: { functionIds: ['app/src/a.js;legacy', 'app/src/a.js;hashed'] },
        },
    ];

    test.each(cases)('Should $description.', ({ chunks, expected }) => {
        const result = buildSymbolTable(chunks, READABLE_IDS);
        const functionIds = result.table.entries.map((entry) => toReadableId(entry.functionId));
        const outsideModulePaths = [...result.outsideModulePaths];
        const unnamedFunctionIds = [...result.unnamedFunctionIds];
        const invalidReadableIds = [...result.invalidReadableIds];

        expect(functionIds).toEqual(expected.functionIds);
        expect(outsideModulePaths).toEqual(expected.outsideModulePaths ?? []);
        expect(unnamedFunctionIds).toEqual(expected.unnamedFunctionIds ?? []);
        expect(invalidReadableIds).toEqual(expected.invalidReadableIds ?? []);
    });

    test('Should give each entry the hashed function ID and the readable name.', () => {
        const chunks = [getChunk(DEBUG_ID_A, [getFunction('app/src/a.js;Cart.total', [1, 3])])];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);

        expect(table.entries).toEqual([
            expect.objectContaining({
                functionId: hashFunctionId('app/src/a.js;Cart.total'),
                name: 'Cart.total',
                sourceFile: 'app/src/a.js',
            }),
        ]);
    });

    test('Should drop copies without a line range when another copy has one.', () => {
        const chunks = [
            getChunk(DEBUG_ID_A, [
                getFunction('app/src/a.js;outer', undefined),
                getFunction('app/src/a.js;outer/inner', [2, 4], 0),
            ]),
            getChunk(DEBUG_ID_B, [
                getFunction('app/src/a.js;outer', [1, 9]),
                getFunction('app/src/a.js;unmapped', undefined),
            ]),
        ];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const entries = table.entries.map(({ functionId, start, parentKey }) => ({
            functionId: toReadableId(functionId),
            located: Boolean(start),
            hasParent: Boolean(parentKey),
        }));

        expect(entries).toEqual([
            { functionId: 'app/src/a.js;outer/inner', located: true, hasParent: false },
            { functionId: 'app/src/a.js;outer', located: true, hasParent: false },
            { functionId: 'app/src/a.js;unmapped', located: false, hasParent: false },
        ]);
    });

    test('Should record which chunks contain each file.', () => {
        const chunks = [
            getChunk(DEBUG_ID_B, [getFunction('app/src/a.js;add', [1, 3])]),
            getChunk(DEBUG_ID_A, [
                getFunction('app/src/a.js;add', [1, 3]),
                getFunction('app/src/b.js;sub', [1, 3]),
            ]),
            getChunk(DEBUG_ID_A, []),
        ];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const fileChunkDebugIds = Object.fromEntries(table.fileChunkDebugIds ?? []);

        expect(table.chunkDebugIds).toEqual([DEBUG_ID_A, DEBUG_ID_B]);
        expect(fileChunkDebugIds).toEqual({
            'app/src/a.js': [DEBUG_ID_A, DEBUG_ID_B],
            'app/src/b.js': [DEBUG_ID_A],
        });
    });

    test('Should leave out chunk debug IDs when a chunk with functions has none.', () => {
        const chunks = [
            getChunk(DEBUG_ID_A, [getFunction('app/src/a.js;add', [1, 3])]),
            getChunk(undefined, [getFunction('app/src/b.js;sub', [1, 3])]),
        ];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);

        expect(table.chunkDebugIds).toBeUndefined();
        expect(table.fileChunkDebugIds).toBeUndefined();
    });

    test('Should only nest functions under enclosing functions of the same file.', () => {
        const chunks = [
            getChunk(DEBUG_ID_A, [
                getFunction('app/src/a.js;outer', [1, 9]),
                // Inlined into `outer` by a minifier.
                getFunction('app/src/b.js;inlined', [1, 3], 0),
                getFunction('app/src/a.js;outer/inner', [2, 4], 1),
            ]),
        ];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const [outer, inlined, inner] = table.entries;

        expect(outer.parentKey).toBeUndefined();
        expect(inlined.parentKey).toBeUndefined();
        expect(inner.parentKey).toBe(outer.key);
    });

    test('Should merge uninstrumented functions and keep instrumented precedence on duplicates.', () => {
        const chunks = [getChunk(DEBUG_ID_A, [getFunction('app/src/a.js;add', [1, 3])])];
        const uninstrumented = [
            // Duplicate of the instrumented function at the same location.
            getUninstrumented('app/src/a.js;add', [1, 3]),
            // Uninstrumented function in the same file.
            getUninstrumented('app/src/a.js;gen', [5, 8]),
            // Uninstrumented function in an excluded file.
            getUninstrumented('app/src/excluded.js;legacy', [1, 4]),
            // Outside repository and invalid IDs should still be left out.
            getUninstrumented('../outside/a.js;nope', [1, 2]),
            getUninstrumented('invalid-id', [1, 2]),
        ];

        const result = buildSymbolTable(chunks, READABLE_IDS, uninstrumented);
        const summary = result.table.entries.map((entry) => ({
            sourceFile: entry.sourceFile,
            name: entry.name,
            instrumented: entry.instrumented,
            hasFunctionId: entry.functionId !== undefined,
        }));

        expect(summary).toEqual([
            { sourceFile: 'app/src/a.js', name: 'add', instrumented: true, hasFunctionId: true },
            { sourceFile: 'app/src/a.js', name: 'gen', instrumented: false, hasFunctionId: false },
            {
                sourceFile: 'app/src/excluded.js',
                name: 'legacy',
                instrumented: false,
                hasFunctionId: false,
            },
        ]);
        expect([...result.outsideModulePaths]).toEqual(['../outside/a.js']);
        expect([...result.invalidReadableIds]).toEqual(['invalid-id']);
    });

    test('Should resolve nesting across instrumented and uninstrumented functions.', () => {
        const chunks = [
            getChunk(DEBUG_ID_A, [
                // Instrumented outer containing uninstrumented middle containing instrumented inner.
                getFunction('app/src/a.js;outer', [1, 20]),
                getFunction('app/src/a.js;outer/mid/inner', [5, 8], 0),
                // Instrumented callback inside an uninstrumented class constructor.
                getFunction('app/src/b.js;Widget.constructor/onClick', [4, 6]),
            ]),
        ];
        const uninstrumented = [
            getUninstrumented('app/src/a.js;outer/mid', [3, 12], 'app/src/a.js;outer'),
            getUninstrumented('app/src/a.js;outer/mid/helper', [9, 11], 'app/src/a.js;outer/mid'),
            getUninstrumented('app/src/b.js;Widget.constructor', [2, 9]),
        ];

        const { table } = buildSymbolTable(chunks, READABLE_IDS, uninstrumented);
        const keyToName = new Map(table.entries.map((entry) => [entry.key, entry.name]));
        const parents = Object.fromEntries(
            table.entries.map((entry) => [
                `${entry.sourceFile}:${entry.name}`,
                entry.parentKey ? keyToName.get(entry.parentKey) : undefined,
            ]),
        );

        expect(parents).toEqual({
            'app/src/a.js:outer': undefined,
            'app/src/a.js:mid': 'outer',
            'app/src/a.js:inner': 'mid',
            'app/src/a.js:helper': 'mid',
            'app/src/b.js:Widget.constructor': undefined,
            'app/src/b.js:onClick': 'Widget.constructor',
        });
    });

    test('Should only drop unlocated copies of the same uninstrumented function.', () => {
        const uninstrumented = [
            getUninstrumented('app/src/a.js;first', undefined),
            getUninstrumented('app/src/a.js;first', [1, 3]),
            getUninstrumented('app/src/a.js;second', undefined),
        ];

        const { table } = buildSymbolTable([], READABLE_IDS, uninstrumented);
        const entries = table.entries.map((entry) => ({
            name: entry.name,
            located: Boolean(entry.start),
        }));

        expect(entries).toEqual([
            { name: 'first', located: true },
            { name: 'second', located: false },
        ]);
    });

    test('Should deduplicate overlapping uninstrumented copies of an instrumented function.', () => {
        const chunks = [
            getChunk(DEBUG_ID_A, [
                // End column or line slightly shifted by minifier/sourcemap.
                {
                    functionId: hashFunctionId('app/src/a.js;add'),
                    start: { line: 1, column: 18 },
                    end: { line: 5, column: 0 },
                    parentIndex: undefined,
                },
            ]),
        ];
        const uninstrumented = [
            {
                readableId: 'app/src/a.js;add',
                start: { line: 1, column: 18 },
                end: { line: 5, column: 1 },
                parentReadableId: undefined,
            },
            {
                readableId: 'app/src/a.js;add',
                start: undefined,
                end: undefined,
                parentReadableId: undefined,
            },
        ];

        const { table } = buildSymbolTable(chunks, READABLE_IDS, uninstrumented);

        expect(table.entries).toHaveLength(1);
        expect(table.entries[0]).toMatchObject({
            name: 'add',
            instrumented: true,
        });
    });

    test('Should attach chunk debug IDs to uninstrumented-only files via chunk sourceFiles and omit empty debug IDs.', () => {
        const chunkWithSources = {
            ...getChunk(DEBUG_ID_A, [getFunction('app/src/a.js;add', [1, 5])]),
            sourceFiles: ['app/src/a.js', 'app/src/excluded.js'],
        };
        const uninstrumented = [getUninstrumented('app/src/excluded.js;legacy', [1, 6])];

        const { table } = buildSymbolTable([chunkWithSources], READABLE_IDS, uninstrumented);
        expect(table.chunkDebugIds).toEqual([DEBUG_ID_A]);
        expect(table.fileChunkDebugIds?.get('app/src/excluded.js')).toEqual([DEBUG_ID_A]);

        const { table: emptyChunkTable } = buildSymbolTable([], READABLE_IDS, uninstrumented);
        expect(emptyChunkTable.chunkDebugIds).toBeUndefined();
        expect(emptyChunkTable.fileChunkDebugIds).toBeUndefined();
    });

    test('Should keep a top-level sibling at module scope when inlined into its caller in the same file.', () => {
        const callerFn = getFunction('app/src/app.js;computeOrderTotal', [33, 59]);
        // Top-level sibling at lines 20–31 inlined as an IIFE inside `computeOrderTotal`.
        const inlinedFn = getFunction('app/src/app.js;applyLoyaltyDiscount', [20, 31], 0);
        const chunks = [getChunk(DEBUG_ID_A, [callerFn, inlinedFn])];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const [computeOrderTotal, applyLoyaltyDiscount] = table.entries;

        expect(computeOrderTotal.parentKey).toBeUndefined();
        expect(applyLoyaltyDiscount.parentKey).toBeUndefined();
    });

    test('Should walk past an inlining sibling to attach to the real enclosing ancestor.', () => {
        const outerFn = getFunction('app/src/a.js;outer', [1, 50]);
        const helperFn = getFunction('app/src/a.js;outer/helper', [10, 25], 0);
        // Nested inside `outer`, inlined into sibling `helper` by a minifier.
        const workerFn = getFunction('app/src/a.js;outer/worker', [30, 40], 1);
        const chunks = [getChunk(DEBUG_ID_A, [outerFn, helperFn, workerFn])];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const [outer, helper, worker] = table.entries;

        expect(outer.parentKey).toBeUndefined();
        expect(helper.parentKey).toBe(outer.key);
        expect(worker.parentKey).toBe(outer.key);
    });

    test('Should preserve single-line nested functions and reject same-line non-enclosing columns.', () => {
        // Column-mapped single-line nested arrow: `function outer(xs) { return xs.map(x => x * 2); }`
        const outerFn = {
            ...getFunction('app/src/a.js;outer', [1, 1]),
            start: { line: 1, column: 19 },
            end: { line: 1, column: 49 },
        };
        const innerFn = {
            ...getFunction('app/src/a.js;outer/<anonymous>', [1, 1], 0),
            start: { line: 1, column: 41 },
            end: { line: 1, column: 46 },
        };
        // Line-only source map: single-line nested function shares `[1:0, 1:0]` with its parent.
        const lineOnlyOuterFn = getFunction('app/src/b.js;outer', [1, 1]);
        const lineOnlyInnerFn = getFunction('app/src/b.js;outer/inner', [1, 1], 2);
        // Column-mapped same-line sibling inlined into an anonymous IIFE (ID check allows it, columns reject it).
        const anonIifeFn = {
            ...getFunction('app/src/c.js;<anonymous>', [1, 1]),
            start: { line: 1, column: 40 },
            end: { line: 1, column: 54 },
        };
        const sameLineSiblingFn = {
            ...getFunction('app/src/c.js;sibling', [1, 1], 4),
            start: { line: 1, column: 13 },
            end: { line: 1, column: 25 },
        };

        const chunk = getChunk(DEBUG_ID_A, [
            outerFn,
            innerFn,
            lineOnlyOuterFn,
            lineOnlyInnerFn,
            anonIifeFn,
            sameLineSiblingFn,
        ]);
        const { table } = buildSymbolTable([chunk], READABLE_IDS);
        const [outer, inner, lineOnlyOuter, lineOnlyInner, anonIife, sameLineSibling] =
            table.entries;

        expect(inner.parentKey).toBe(outer.key);
        expect(lineOnlyInner.parentKey).toBe(lineOnlyOuter.key);
        expect(anonIife.parentKey).toBeUndefined();
        expect(sameLineSibling.parentKey).toBeUndefined();
    });

    test('Should reject inlining into an anonymous outer function when source ranges do not enclose.', () => {
        const iifeFn = getFunction('app/src/a.js;<anonymous>', [1, 10]);
        // Top-level sibling outside the IIFE, inlined into it by a minifier.
        const helperFn = getFunction('app/src/a.js;helper', [12, 20], 0);
        // Legitimate named function declared inside the IIFE.
        const initFn = getFunction('app/src/a.js;init', [3, 8], 0);
        const chunks = [getChunk(DEBUG_ID_A, [iifeFn, helperFn, initFn])];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const [iife, helper, init] = table.entries;

        expect(iife.parentKey).toBeUndefined();
        expect(helper.parentKey).toBeUndefined();
        expect(init.parentKey).toBe(iife.key);
    });

    test('Should guard against inlining across unrelated scopes even without source maps.', () => {
        const totalFn = getFunction('app/src/a.js;computeOrderTotal', undefined);
        const discountFn = getFunction('app/src/a.js;applyLoyaltyDiscount', undefined, 0);
        const outerFn = getFunction('app/src/a.js;outer', undefined);
        const helperFn = getFunction('app/src/a.js;outer/helper', undefined, 2);
        // Sibling `outer/worker` inlined into `outer/helper` with no source map.
        const workerFn = getFunction('app/src/a.js;outer/worker', undefined, 3);
        const chunks = [getChunk(DEBUG_ID_A, [totalFn, discountFn, outerFn, helperFn, workerFn])];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const [computeOrderTotal, applyLoyaltyDiscount, outer, helper, worker] = table.entries;

        expect(computeOrderTotal.parentKey).toBeUndefined();
        expect(applyLoyaltyDiscount.parentKey).toBeUndefined();
        expect(outer.parentKey).toBeUndefined();
        expect(helper.parentKey).toBe(outer.key);
        expect(worker.parentKey).toBe(outer.key);
    });

    test('Should keep the real parent when a function is inlined in one chunk and nested in another.', () => {
        // Chunk A: `outer/worker` is inlined into unrelated `caller` (so no valid parent here).
        const chunkA = getChunk(DEBUG_ID_A, [
            getFunction('app/src/a.js;caller', [60, 80]),
            getFunction('app/src/a.js;outer/worker', [30, 40], 0),
        ]);
        // Chunk B: `outer/worker` appears inside its real enclosing parent `outer`.
        const chunkB = getChunk(DEBUG_ID_B, [
            getFunction('app/src/a.js;outer', [1, 50]),
            getFunction('app/src/a.js;outer/worker', [30, 40], 0),
        ]);

        const { table } = buildSymbolTable([chunkA, chunkB], READABLE_IDS);
        const outer = table.entries.find((entry) => entry.name === 'outer');
        const worker = table.entries.find((entry) => entry.name === 'worker');

        expect(worker?.parentKey).toBe(outer?.key);

        // Reverse chunk order must produce the same result.
        const reversed = buildSymbolTable([chunkB, chunkA], READABLE_IDS);
        const reversedOuter = reversed.table.entries.find((entry) => entry.name === 'outer');
        const reversedWorker = reversed.table.entries.find((entry) => entry.name === 'worker');

        expect(reversedWorker?.parentKey).toBe(reversedOuter?.key);
    });

    test('Should prefer a tighter located parent across chunks over an outer or unlocated copy.', () => {
        const chunkA = getChunk(DEBUG_ID_A, [
            getFunction('app/src/a.js;outer', [1, 50]),
            getFunction('app/src/a.js;outer/mid/leaf', [25, 30], 0),
            getFunction('app/src/b.js;outer', undefined),
            getFunction('app/src/b.js;outer/child', [10, 15], 2),
        ]);
        const chunkB = getChunk(DEBUG_ID_B, [
            getFunction('app/src/a.js;outer', [1, 50]),
            getFunction('app/src/a.js;outer/mid', [20, 40], 0),
            getFunction('app/src/a.js;outer/mid/leaf', [25, 30], 1),
            getFunction('app/src/b.js;outer', [1, 30]),
            getFunction('app/src/b.js;outer/child', [10, 15], 3),
        ]);
        const { table } = buildSymbolTable([chunkA, chunkB], READABLE_IDS);
        const outerA = table.entries.find(
            (entry) => entry.sourceFile === 'app/src/a.js' && entry.name === 'outer',
        );
        const midA = table.entries.find(
            (entry) => entry.sourceFile === 'app/src/a.js' && entry.name === 'mid',
        );
        const leafA = table.entries.find(
            (entry) => entry.sourceFile === 'app/src/a.js' && entry.name === 'leaf',
        );
        const outerB = table.entries.find(
            (entry) => entry.sourceFile === 'app/src/b.js' && entry.name === 'outer',
        );
        const childB = table.entries.find(
            (entry) => entry.sourceFile === 'app/src/b.js' && entry.name === 'child',
        );

        expect(leafA?.parentKey).toBe(midA?.key);
        expect(midA?.parentKey).toBe(outerA?.key);
        expect(childB?.parentKey).toBe(outerB?.key);
    });

    test('Should not attach an inlined sibling to a non-enclosing grandparent when dropping unlocated copies.', () => {
        const chunkA = getChunk(DEBUG_ID_A, [
            getFunction('app/src/a.js;<anonymous>', [1, 10]),
            // Unlocated inner anonymous function with an unrelated sibling inlined into it.
            getFunction('app/src/a.js;<anonymous>#1', undefined, 0),
            getFunction('app/src/a.js;helper', [20, 30], 1),
        ]);
        const chunkB = getChunk(DEBUG_ID_B, [getFunction('app/src/a.js;<anonymous>#1', [2, 8])]);
        const { table } = buildSymbolTable([chunkA, chunkB], READABLE_IDS);
        const helper = table.entries.find((entry) => entry.name === 'helper');

        expect(helper?.parentKey).toBeUndefined();
    });

    test('Should resolve mixed nesting cleanly when a nested instrumented function was inlined into a sibling.', () => {
        const callerFn = getFunction('app/src/a.js;caller', [30, 50]);
        // Lives inside uninstrumented `uninstWrapper` (lines 1–20), inlined into `caller`.
        const innerFn = getFunction('app/src/a.js;uninstWrapper/inner', [5, 10], 0);
        // Sibling on the closing line of `uninstWrapper` (line-only map).
        const trailingSiblingFn = getFunction('app/src/a.js;trailingSibling', [20, 20]);
        // Line-only instrumented parent enclosing an uninstrumented child with exact AST columns.
        const lineOnlyOuterFn = getFunction('app/src/b.js;outer', [1, 3]);
        const chunk = getChunk(DEBUG_ID_A, [callerFn, innerFn, trailingSiblingFn, lineOnlyOuterFn]);
        const uninstrumented = [
            getUninstrumented('app/src/a.js;uninstWrapper', [1, 20]),
            {
                readableId: 'app/src/b.js;outer/gen',
                start: { line: 2, column: 30 },
                end: { line: 3, column: 2 },
                parentReadableId: 'app/src/b.js;outer',
            },
        ];

        const { table } = buildSymbolTable([chunk], READABLE_IDS, uninstrumented);
        const keyToName = new Map<string, string>();
        for (const entry of table.entries) {
            keyToName.set(entry.key, entry.name);
        }
        const parents: Record<string, string | undefined> = {};
        for (const entry of table.entries) {
            parents[`${entry.sourceFile}:${entry.name}`] = entry.parentKey
                ? keyToName.get(entry.parentKey)
                : undefined;
        }

        expect(parents).toEqual({
            'app/src/a.js:caller': undefined,
            'app/src/a.js:uninstWrapper': undefined,
            'app/src/a.js:inner': 'uninstWrapper',
            'app/src/a.js:trailingSibling': undefined,
            'app/src/b.js:outer': undefined,
            'app/src/b.js:gen': 'outer',
        });
    });
});

describe('serializeSymbolTable', () => {
    test('Should convert the table to SymDB scopes in source order.', () => {
        const chunks = [
            getChunk(DEBUG_ID_A, [
                getFunction('app/src/b.js;Cart.size:get', [10, 12]),
                getFunction('app/src/b.js;outer', [1, 8]),
                getFunction('app/src/b.js;outer/<anonymous>#1', [3, 5], 1),
                getFunction('app/src/a.js;unmapped', undefined),
            ]),
        ];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);

        expect(serializeSymbolTable(table, '1.0.0')).toEqual({
            language: 'browser',
            version: '1.0.0',
            chunk_debug_ids: [DEBUG_ID_A],
            scopes: [
                {
                    scope_type: 'MODULE',
                    name: 'app/src/a.js',
                    source_file: 'app/src/a.js',
                    language_specifics: { chunk_debug_ids: [DEBUG_ID_A] },
                    scopes: [
                        {
                            scope_type: 'FUNCTION',
                            name: 'unmapped',
                            source_file: 'app/src/a.js',
                            language_specifics: {
                                function_id: hashFunctionId('app/src/a.js;unmapped'),
                                instrumented: true,
                            },
                        },
                    ],
                },
                {
                    scope_type: 'MODULE',
                    name: 'app/src/b.js',
                    source_file: 'app/src/b.js',
                    language_specifics: { chunk_debug_ids: [DEBUG_ID_A] },
                    scopes: [
                        {
                            scope_type: 'FUNCTION',
                            name: 'outer',
                            source_file: 'app/src/b.js',
                            start_line: 1,
                            end_line: 8,
                            language_specifics: {
                                function_id: hashFunctionId('app/src/b.js;outer'),
                                instrumented: true,
                            },
                            scopes: [
                                {
                                    scope_type: 'FUNCTION',
                                    name: '<anonymous>',
                                    source_file: 'app/src/b.js',
                                    start_line: 3,
                                    end_line: 5,
                                    language_specifics: {
                                        function_id: hashFunctionId(
                                            'app/src/b.js;outer/<anonymous>#1',
                                        ),
                                        instrumented: true,
                                    },
                                },
                            ],
                        },
                        {
                            scope_type: 'FUNCTION',
                            name: 'Cart.size:get',
                            source_file: 'app/src/b.js',
                            start_line: 10,
                            end_line: 12,
                            language_specifics: {
                                function_id: hashFunctionId('app/src/b.js;Cart.size:get'),
                                instrumented: true,
                            },
                        },
                    ],
                },
            ],
        });
    });

    test('Should serialize uninstrumented functions with instrumented: false and no function_id.', () => {
        const chunks = [getChunk(DEBUG_ID_A, [getFunction('app/src/a.js;add', [1, 5])])];
        const uninstrumented = [
            getUninstrumented('app/src/a.js;add/gen', [2, 4], 'app/src/a.js;add'),
            getUninstrumented('app/src/excluded.js;legacy', [1, 6]),
        ];
        const { table } = buildSymbolTable(chunks, READABLE_IDS, uninstrumented);

        expect(serializeSymbolTable(table, '1.0.0')).toEqual({
            language: 'browser',
            version: '1.0.0',
            chunk_debug_ids: [DEBUG_ID_A],
            scopes: [
                {
                    scope_type: 'MODULE',
                    name: 'app/src/a.js',
                    source_file: 'app/src/a.js',
                    language_specifics: { chunk_debug_ids: [DEBUG_ID_A] },
                    scopes: [
                        {
                            scope_type: 'FUNCTION',
                            name: 'add',
                            source_file: 'app/src/a.js',
                            start_line: 1,
                            end_line: 5,
                            language_specifics: {
                                function_id: hashFunctionId('app/src/a.js;add'),
                                instrumented: true,
                            },
                            scopes: [
                                {
                                    scope_type: 'FUNCTION',
                                    name: 'gen',
                                    source_file: 'app/src/a.js',
                                    start_line: 2,
                                    end_line: 4,
                                    language_specifics: {
                                        instrumented: false,
                                    },
                                },
                            ],
                        },
                    ],
                },
                {
                    scope_type: 'MODULE',
                    name: 'app/src/excluded.js',
                    source_file: 'app/src/excluded.js',
                    scopes: [
                        {
                            scope_type: 'FUNCTION',
                            name: 'legacy',
                            source_file: 'app/src/excluded.js',
                            start_line: 1,
                            end_line: 6,
                            language_specifics: {
                                instrumented: false,
                            },
                        },
                    ],
                },
            ],
        });
    });

    test('Should leave out the version and chunk debug IDs when unknown.', () => {
        const chunks = [getChunk(undefined, [getFunction('app/src/a.js;add', [1, 3])])];
        const { table } = buildSymbolTable(chunks, READABLE_IDS);
        const payload = serializeSymbolTable(table, undefined);

        expect(payload).not.toHaveProperty('version');
        expect(payload).not.toHaveProperty('chunk_debug_ids');
        expect(payload.scopes[0]).not.toHaveProperty('language_specifics');
    });

    test('Should serialize explicit param_names and local_names arrays (including empty) when present and omit for legacy entries.', () => {
        const addFn = getFunction('app/src/a.js;add', [1, 3]);
        const noopFn = getFunction('app/src/a.js;noop', [5, 6]);
        const legacyFn = getFunction('app/src/a.js;legacy', [8, 9]);
        const functionVariables = new Map([
            [addFn.functionId, { params: ['a', 'b'], locals: ['sum'] }],
            [noopFn.functionId, { params: [], locals: [] }],
        ]);
        const chunks = [getChunk(DEBUG_ID_A, [addFn, noopFn, legacyFn])];
        const { table } = buildSymbolTable(chunks, READABLE_IDS, [], functionVariables);
        const payload = serializeSymbolTable(table, '1.0.0');

        expect(payload.scopes[0].scopes).toEqual([
            {
                scope_type: 'FUNCTION',
                name: 'add',
                source_file: 'app/src/a.js',
                start_line: 1,
                end_line: 3,
                language_specifics: {
                    function_id: addFn.functionId,
                    instrumented: true,
                    param_names: ['a', 'b'],
                    local_names: ['sum'],
                },
            },
            {
                scope_type: 'FUNCTION',
                name: 'noop',
                source_file: 'app/src/a.js',
                start_line: 5,
                end_line: 6,
                language_specifics: {
                    function_id: noopFn.functionId,
                    instrumented: true,
                    param_names: [],
                    local_names: [],
                },
            },
            {
                scope_type: 'FUNCTION',
                name: 'legacy',
                source_file: 'app/src/a.js',
                start_line: 8,
                end_line: 9,
                language_specifics: {
                    function_id: legacyFn.functionId,
                    instrumented: true,
                },
            },
        ]);
    });
});
