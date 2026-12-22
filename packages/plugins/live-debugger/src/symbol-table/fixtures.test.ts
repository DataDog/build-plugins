// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { mkdir, outputFile, rm } from '@dd/core/helpers/fs';
import type { Input, Output } from '@dd/core/types';
import { getTempWorkingDir } from '@dd/tests/_jest/helpers/env';
import { getMockLogger } from '@dd/tests/_jest/helpers/mocks';
import path from 'path';
import { gunzipSync } from 'zlib';

import { SYMBOL_TABLE_MAX_PART_BYTES } from '../constants';
import { hashFunctionId } from '../transform/functionId';
import { transformCode } from '../transform/index';
import type { TransformOptions } from '../transform/index';

import fixtureWithoutQualifiedNames from './fixtures/upload-without-qualified-names.json';
import fixture from './fixtures/upload.json';
import { generateSymbolTable } from './index';
import type { SymDbScope } from './serialize';
import { serializeSymbolTable } from './serialize';
import type { ModuleUninstrumentedFunction } from './types';
import { createUploadParts } from './upload';
import type { SymbolTableUploadContext } from './upload';

const UPLOAD_ID = '00000000-0000-4000-8000-000000000000';
const UPLOAD_CONTEXT: SymbolTableUploadContext = {
    apiKey: 'api-key',
    site: 'datadoghq.com',
    service: 'fixture-service',
    version: '1.0.0',
    repositoryUrl: 'https://github.com/DataDog/symbol-table-fixture',
    commitSha: '0000000000000000000000000000000000000000',
    bundlerName: 'esbuild',
    pluginVersion: '0.0.0',
};

const TRANSFORM_OPTIONS: Omit<TransformOptions, 'code' | 'filePath' | 'repositoryRoot'> = {
    honorSkipComments: true,
    functionTypes: undefined,
    namedOnly: false,
    decorators: 'legacy',
    exceptionReplay: true,
    hasUndefinedTopLevelThis: true,
};

// Each module is emitted as its own chunk, with a source map and a debug ID.
const MODULES = [
    {
        moduleId: 'app/src/names.js',
        debugId: '11111111-1111-4111-8111-111111111111',
        code: `export function load(items) {
    items.forEach((item) => {
        const log = () => {
            console.log(item);
        };
        log();
    });
    return items.map((item) => {
        return item * 2;
    });
}

export function render(label) {
    const wrap = (text) => {
        return '<p>' + text + '</p>';
    };
    return wrap(label);
}

export class Cart {
    constructor(items) {
        this.items = items;
        this.size = () => {
            return this.items.length;
        };
    }

    total() {
        return this.items.reduce((sum, item) => {
            return sum + item;
        }, 0);
    }

    get count() {
        return this.items.length;
    }

    static create() {
        return new Cart([]);
    }
}

export const handlers = {
    'save;draft/now'() {
        return true;
    },
};

export function* ids() {
    yield 1;
}
`,
    },
    // Two modules of the same file, like the blocks of a Vue component, whose anonymous functions
    // get the same function ID at different places.
    {
        moduleId: 'app/src/Widget.vue?vue&type=template&lang.js',
        debugId: '22222222-2222-4222-8222-222222222222',
        code: `

export const labels = ['a'].map((label) => {
    return label.toUpperCase();
});
`,
    },
    {
        moduleId: 'app/src/Widget.vue?vue&type=script&lang.js',
        debugId: '33333333-3333-4333-8333-333333333333',
        code: `








export const counts = [1].map((count) => {
    return count + 1;
});
`,
    },
];

type FlatScope = {
    sourceFile: string;
    functionId: string | undefined;
    qualifiedName: string | undefined;
};

const flattenScopes = (scopes: readonly SymDbScope[] = []): FlatScope[] =>
    scopes.flatMap((scope) => {
        const children = flattenScopes(scope.scopes);
        if (scope.scope_type === 'MODULE') {
            return children;
        }
        const flatScope: FlatScope = {
            sourceFile: scope.source_file,
            functionId: scope.language_specifics?.function_id,
            qualifiedName: scope.language_specifics?.qualified_name,
        };
        return [flatScope, ...children];
    });

// The upload's file part as plugin versions without qualified names make it.
const removeQualifiedNames = (value: unknown): unknown => {
    if (Array.isArray(value)) {
        return value.map(removeQualifiedNames);
    }
    if (typeof value !== 'object' || value === null) {
        return value;
    }
    const entries = Object.entries(value)
        .filter(([key]) => key !== 'qualified_name')
        .map(([key, child]) => [key, removeQualifiedNames(child)]);
    return Object.fromEntries(entries);
};

// Instrument the fixture's modules, emit each one as a chunk, and return the upload's file part
// with the scopes it was made from.
const getUpload = async (workingDir: string) => {
    const gitDir = path.resolve(workingDir, '.git');
    await mkdir(gitDir);

    const outputs: Output[] = [];
    const readableIds = new Map<string, string>();
    const uninstrumentedFunctions: ModuleUninstrumentedFunction[] = [];
    for (const { moduleId, debugId, code } of MODULES) {
        const filePath = path.resolve(workingDir, moduleId);
        const result = transformCode({
            ...TRANSFORM_OPTIONS,
            code,
            filePath,
            repositoryRoot: workingDir,
        });
        for (const [functionId, readableId] of Object.entries(result.readableIds)) {
            readableIds.set(functionId, readableId);
        }
        uninstrumentedFunctions.push(...result.uninstrumentedFunctions);

        const chunkName = `${debugId}.js`;
        const chunkPath = path.resolve(workingDir, 'dist', chunkName);
        const bootstrap = `globalThis.__DD_LIVE_DEBUGGER_BUILD__={"debugId":"${debugId}"};`;
        const chunkCode = `${result.code}\n${bootstrap}\n`;
        const sourceMap = JSON.stringify(result.map);
        // eslint-disable-next-line no-await-in-loop
        await outputFile(chunkPath, chunkCode);
        // eslint-disable-next-line no-await-in-loop
        await outputFile(`${chunkPath}.map`, sourceMap);

        const input: Input = {
            filepath: filePath,
            name: moduleId,
            size: code.length,
            type: 'js',
            dependencies: new Set(),
            dependents: new Set(),
        };
        outputs.push({
            filepath: chunkPath,
            name: chunkName,
            size: chunkCode.length,
            type: 'js',
            inputs: [input],
        });
    }

    const table = await generateSymbolTable({
        outputs,
        buildRoot: workingDir,
        readableIds,
        uninstrumentedFunctions,
        log: getMockLogger(),
    });
    if (!table) {
        throw new Error('Expected a symbol table.');
    }

    const payload = serializeSymbolTable(table, UPLOAD_CONTEXT.version);
    const parts = await createUploadParts(
        payload,
        UPLOAD_CONTEXT,
        UPLOAD_ID,
        SYMBOL_TABLE_MAX_PART_BYTES,
    );
    expect(parts).toHaveLength(1);
    const content = gunzipSync(parts[0].file).toString('utf-8');
    const file: unknown = JSON.parse(content);
    return { file, scopes: payload.scopes };
};

/**
 * The fixtures are the upload's file part for a small build, as this version of the plugin makes it
 * and as versions without qualified names do, for the services that read browser symbols. After an
 * intended change to the upload, such as new function IDs, replace `upload.json` with the received
 * file part, and `upload-without-qualified-names.json` with it without `qualified_name`.
 */
describe('Live Debugger symbol upload fixtures', () => {
    let workingDir: string;
    let uploadedFile: unknown;
    let uploadedScopes: SymDbScope[];

    beforeAll(async () => {
        const jestSeed = jest.getSeed();
        const seed = `${Math.abs(jestSeed)}.symbol-table-fixtures`;
        workingDir = getTempWorkingDir(seed);
        const upload = await getUpload(workingDir);
        uploadedFile = upload.file;
        uploadedScopes = upload.scopes;
    });

    afterAll(async () => {
        await rm(workingDir);
    });

    test('Should match the fixture.', () => {
        expect(uploadedFile).toEqual(fixture);
    });

    test('Should keep the fixtures the same apart from qualified names.', () => {
        const fixtureWithQualifiedNamesRemoved = removeQualifiedNames(fixture);
        expect(fixtureWithQualifiedNamesRemoved).toEqual(fixtureWithoutQualifiedNames);
    });

    test('Should give each function ID the qualified name it stands for.', () => {
        const scopes = flattenScopes(uploadedScopes);
        const instrumentedScopes = scopes.filter((scope) => scope.functionId !== undefined);
        const uninstrumentedScopes = scopes.filter((scope) => scope.functionId === undefined);

        expect(instrumentedScopes.length).toBeGreaterThan(0);
        expect(uninstrumentedScopes.length).toBeGreaterThan(0);
        for (const { sourceFile, functionId, qualifiedName } of instrumentedScopes) {
            const readableId = `${sourceFile};${qualifiedName}`;
            const expectedFunctionId = hashFunctionId(readableId);
            expect(functionId).toBe(expectedFunctionId);
        }
        for (const { qualifiedName } of uninstrumentedScopes) {
            expect(qualifiedName).toBeUndefined();
        }
    });
});
