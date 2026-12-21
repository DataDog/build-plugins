// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { existsSync, mkdir, outputFile, rm } from '@dd/core/helpers/fs';
import type { Env } from '@dd/core/types';
import { getTempWorkingDir } from '@dd/tests/_jest/helpers/env';
import { getContextMock, getMockLogger, mockLogFn } from '@dd/tests/_jest/helpers/mocks';
import path from 'path';

import { hashFunctionId } from '../transform/functionId';
import type { LiveDebuggerOptionsWithDefaults } from '../types';

import { generateSymbolTable, getUploadSetup, writeSymbolTable } from './index';

const PAYLOAD = { language: 'browser' as const, scopes: [] };

describe('Live Debugger symbol table', () => {
    let workingDir: string;

    beforeEach(() => {
        const seed = `${Math.abs(jest.getSeed())}.symbol-table-unit.${Date.now()}`;
        workingDir = getTempWorkingDir(seed);
    });

    afterEach(async () => {
        await rm(workingDir);
    });

    test('Should not write the dump inside the output directory.', async () => {
        const outDir = path.resolve(workingDir, 'dist');
        const dumpPath = path.resolve(outDir, 'symbol-table.json');

        await writeSymbolTable(PAYLOAD, dumpPath, outDir, getMockLogger());

        expect(existsSync(dumpPath)).toBe(false);
        expect(mockLogFn).toHaveBeenCalledWith(
            expect.stringContaining('inside the output directory'),
            'warn',
        );
    });

    test('Should write the dump outside the output directory.', async () => {
        const outDir = path.resolve(workingDir, 'dist');
        const dumpPath = path.resolve(workingDir, 'symbol-table.json');

        await writeSymbolTable(PAYLOAD, dumpPath, outDir, getMockLogger());

        expect(existsSync(dumpPath)).toBe(true);
    });

    test('Should skip the table outside a git repository.', async () => {
        const table = await generateSymbolTable({
            outputs: [],
            buildRoot: workingDir,
            readableIds: new Map(),
            log: getMockLogger(),
        });

        expect(table).toBeUndefined();
        expect(mockLogFn).toHaveBeenCalledWith(
            expect.stringContaining("isn't in a git repository"),
            'warn',
        );
    });

    test('Should leave out and count the functions without a readable ID.', async () => {
        const gitDir = path.resolve(workingDir, '.git');
        await mkdir(gitDir);
        const namedId = 'app/src/a.js;add';
        const namedFunctionId = hashFunctionId(namedId);
        const instrumented = (functionId: string) =>
            `function f(){let p=globalThis.$dd?.${functionId}?.();try{}catch(e){throw p?.$ddt(e),e}}`;
        const code = [namedFunctionId, 'unnamed00001', 'unnamed00002', 'unnamed00001']
            .map(instrumented)
            .join('\n');
        const filepath = path.resolve(workingDir, 'dist/main.js');
        await outputFile(filepath, code);

        const table = await generateSymbolTable({
            outputs: [{ filepath, name: 'main.js', size: code.length, type: 'js', inputs: [] }],
            buildRoot: workingDir,
            readableIds: new Map([[namedFunctionId, namedId]]),
            log: getMockLogger(),
        });

        const functionIds = table?.entries.map((entry) => entry.functionId);
        expect(functionIds).toEqual([namedFunctionId]);
        expect(mockLogFn).toHaveBeenCalledWith(
            expect.stringContaining("left out 2 function(s) whose name the build didn't keep"),
            'warn',
        );
    });

    test('Should include uninstrumented functions alongside instrumented chunk functions.', async () => {
        const gitDir = path.resolve(workingDir, '.git');
        await mkdir(gitDir);
        const namedId = 'app/src/a.js;add';
        const namedFunctionId = hashFunctionId(namedId);
        const code = `function f(){let p=globalThis.$dd?.${namedFunctionId}?.();try{}catch(e){throw p?.$ddt(e),e}}`;
        const filepath = path.resolve(workingDir, 'dist/main.js');
        await outputFile(filepath, code);

        const table = await generateSymbolTable({
            outputs: [{ filepath, name: 'main.js', size: code.length, type: 'js', inputs: [] }],
            buildRoot: workingDir,
            readableIds: new Map([[namedFunctionId, namedId]]),
            uninstrumentedFunctions: [
                {
                    readableId: 'app/src/excluded.js;legacy',
                    start: { line: 1, column: 20 },
                    end: { line: 3, column: 1 },
                    parentReadableId: undefined,
                },
            ],
            log: getMockLogger(),
        });

        expect(table?.entries).toEqual([
            expect.objectContaining({
                functionId: namedFunctionId,
                instrumented: true,
                name: 'add',
                sourceFile: 'app/src/a.js',
            }),
            expect.objectContaining({
                functionId: undefined,
                instrumented: false,
                name: 'legacy',
                sourceFile: 'app/src/excluded.js',
                start: { line: 1, column: 20 },
                end: { line: 3, column: 1 },
            }),
        ]);
    });

    test('Should filter out uninstrumented functions from modules absent from emitted chunk inputs.', async () => {
        const gitDir = path.resolve(workingDir, '.git');
        await mkdir(gitDir);
        const filepath = path.resolve(workingDir, 'dist/main.js');
        await outputFile(filepath, 'console.log("hi");');
        const shippedAbs = path.resolve(workingDir, 'app/src/shipped.js');
        const loaderChainAbs = `javascript/esm|/loader.js!${path.resolve(workingDir, 'app/src/loader-shipped.js')}?query|layer`;

        const makeInput = (inputPath: string) => ({
            filepath: inputPath,
            name: path.basename(inputPath),
            size: 10,
            type: 'js',
            dependencies: new Set<never>(),
            dependents: new Set<never>(),
        });

        const table = await generateSymbolTable({
            outputs: [
                {
                    filepath,
                    name: 'main.js',
                    size: 18,
                    type: 'js',
                    inputs: [makeInput(`javascript/auto|${shippedAbs}`), makeInput(loaderChainAbs)],
                },
            ],
            buildRoot: workingDir,
            readableIds: new Map(),
            uninstrumentedFunctions: [
                {
                    readableId: 'app/src/shipped.js;kept',
                    start: { line: 1, column: 10 },
                    end: { line: 3, column: 0 },
                    parentReadableId: undefined,
                },
                {
                    readableId: 'app/src/loader-shipped.js;alsoKept',
                    start: { line: 1, column: 10 },
                    end: { line: 3, column: 0 },
                    parentReadableId: undefined,
                },
                {
                    readableId: 'app/src/dead.js;dropped',
                    start: { line: 1, column: 10 },
                    end: { line: 3, column: 0 },
                    parentReadableId: undefined,
                },
            ],
            log: getMockLogger(),
        });

        expect(table?.entries.map((entry) => `${entry.sourceFile}:${entry.name}`)).toEqual([
            'app/src/shipped.js:kept',
            'app/src/loader-shipped.js:alsoKept',
        ]);
    });
});

describe('getUploadSetup', () => {
    const options = {
        version: '1.0.0',
        service: 'shop',
        enableGit: true,
        uploadSymbols: true,
    } satisfies Partial<LiveDebuggerOptionsWithDefaults>;

    const cases: {
        description: string;
        options: Partial<LiveDebuggerOptionsWithDefaults>;
        apiKey: string | undefined;
        env: Env;
        expected: unknown;
    }[] = [
        {
            description: 'upload with an API key, a service, a version and git in production',
            options,
            apiKey: 'api-key',
            env: 'production',
            expected: {
                settings: {
                    apiKey: 'api-key',
                    site: 'datadoghq.com',
                    service: 'shop',
                    version: '1.0.0',
                },
            },
        },
        {
            description: 'upload in development when configured',
            options,
            apiKey: 'api-key',
            env: 'development',
            expected: {
                settings: {
                    apiKey: 'api-key',
                    site: 'datadoghq.com',
                    service: 'shop',
                    version: '1.0.0',
                },
            },
        },
        {
            description: 'skip in a test environment even when uploadSymbols is true',
            options,
            apiKey: 'api-key',
            env: 'test',
            expected: {
                skipReason: expect.stringContaining('test environment'),
                logLevel: 'warn',
            },
        },
        {
            description: 'skip when uploadSymbols is false in production',
            options: { ...options, uploadSymbols: false },
            apiKey: 'api-key',
            env: 'production',
            expected: {
                skipReason: expect.stringContaining('liveDebugger.uploadSymbols: false'),
                logLevel: 'info',
            },
        },
        {
            description: 'skip without an API key',
            options,
            apiKey: undefined,
            env: 'production',
            expected: { skipReason: expect.stringContaining('API key'), logLevel: 'warn' },
        },
        {
            description: 'skip without a service',
            options: { ...options, service: undefined },
            apiKey: 'api-key',
            env: 'production',
            expected: {
                skipReason: expect.stringContaining('metadata.service'),
                logLevel: 'warn',
            },
        },
        {
            description: 'skip without a version',
            options: { ...options, version: undefined },
            apiKey: 'api-key',
            env: 'production',
            expected: {
                skipReason: expect.stringContaining('metadata.version'),
                logLevel: 'warn',
            },
        },
        {
            description: 'skip when git is disabled',
            options: { ...options, enableGit: false },
            apiKey: 'api-key',
            env: 'production',
            expected: { skipReason: expect.stringContaining('enableGit'), logLevel: 'warn' },
        },
    ];

    test.each(cases)(
        'Should $description.',
        ({ options: pluginOptions, apiKey, env, expected }) => {
            const context = getContextMock({ auth: { apiKey, site: 'datadoghq.com' }, env });
            const validatedOptions: LiveDebuggerOptionsWithDefaults = {
                service: undefined,
                version: undefined,
                enableGit: true,
                debugId: false,
                include: [],
                exclude: [],
                fileExtensions: 'all',
                honorSkipComments: true,
                functionTypes: undefined,
                namedOnly: false,
                minFunctionSize: 0,
                exportedOnlyDepth: undefined,
                decorators: 'legacy',
                exceptionReplay: false,
                uploadSymbols: true,
                ...pluginOptions,
            };

            expect(getUploadSetup(validatedOptions, context)).toEqual(expected);
        },
    );
});
