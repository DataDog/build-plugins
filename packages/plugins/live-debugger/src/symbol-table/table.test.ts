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
                qualifiedName: 'Cart.total',
                sourceFile: 'app/src/a.js',
            }),
        ]);
    });

    const qualifiedNameCases = [
        {
            description: 'functions that share an ID at different places',
            chunks: [
                getChunk(DEBUG_ID_A, [getFunction('app/src/a.js;load/<anonymous>#1', [1, 3])]),
                getChunk(DEBUG_ID_B, [getFunction('app/src/a.js;load/<anonymous>#1', [5, 7])]),
            ],
            expected: [
                { name: '<anonymous>', qualifiedName: 'load/<anonymous>#1', start: 1 },
                { name: '<anonymous>', qualifiedName: 'load/<anonymous>#1', start: 5 },
            ],
        },
        {
            // A cache can return modules that a version of the plugin from before the hashes built.
            description: 'functions whose ID is still a readable ID',
            chunks: [
                getChunk(DEBUG_ID_A, [getLegacyFunction('app/src/a.js;Cart.total/legacy', [1, 3])]),
            ],
            expected: [{ name: 'legacy', qualifiedName: 'Cart.total/legacy', start: 1 }],
        },
    ];

    test.each(qualifiedNameCases)(
        'Should give the qualified name of $description.',
        ({ chunks, expected }) => {
            const { table } = buildSymbolTable(chunks, READABLE_IDS);
            const names = table.entries.map(({ name, qualifiedName, start }) => ({
                name,
                qualifiedName,
                start: start?.line,
            }));

            expect(names).toEqual(expected);
        },
    );

    test('Should drop copies without a line range when another copy has one.', () => {
        const chunks = [
            getChunk(DEBUG_ID_A, [
                getFunction('app/src/a.js;outer', undefined),
                getFunction('app/src/a.js;inner', [2, 4], 0),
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
            { functionId: 'app/src/a.js;inner', located: true, hasParent: false },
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
                getFunction('app/src/a.js;inner', [2, 4], 1),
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
                                qualified_name: 'unmapped',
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
                                qualified_name: 'outer',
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
                                        qualified_name: 'outer/<anonymous>#1',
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
                                qualified_name: 'Cart.size:get',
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
                                qualified_name: 'add',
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
});
