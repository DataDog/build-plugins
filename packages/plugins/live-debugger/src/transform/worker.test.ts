// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { TransformWorkerPool } from '@dd/core/helpers/workerPool';
import remapping from '@jridgewell/remapping';
import { TraceMap, decodedMappings, traceSegment } from '@jridgewell/trace-mapping';
import { build } from 'esbuild';
import fs from 'fs';
import MagicString from 'magic-string';
import { builtinModules } from 'module';
import os from 'os';
import path from 'path';

import type {
    InstrumentFileResult,
    LiveDebuggerWorkerInitData,
    LiveDebuggerWorkerTask,
} from './instrumentFile';
import { instrumentFile } from './instrumentFile';

const EXTERNAL_PACKAGES = [
    '@babel/parser',
    '@babel/traverse',
    '@babel/types',
    '@jridgewell/remapping',
    '@jridgewell/trace-mapping',
    'magic-string',
    'json-stream-stringify',
    'chalk',
    'picomatch',
];

describe('live-debugger built worker', () => {
    let tempDir = '';
    let builtWorkerPath = '';

    beforeAll(async () => {
        tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dd-ld-worker-test-')));
        builtWorkerPath = path.join(tempDir, 'live-debugger-worker.js');

        await build({
            entryPoints: [path.resolve(__dirname, './worker.ts')],
            outfile: builtWorkerPath,
            bundle: true,
            platform: 'node',
            format: 'cjs',
            external: [...builtinModules, ...EXTERNAL_PACKAGES],
        });
    });

    afterAll(() => {
        if (tempDir) {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    it('only emits Node built-in top-level requires before bootstrapWorkerRequire executes', () => {
        const src = fs.readFileSync(builtWorkerPath, 'utf-8');
        const bootstrapIdx = src.indexOf('bootstrapWorkerRequire');
        expect(bootstrapIdx).toBeGreaterThan(0);

        // Check static require("...") calls across the bundle outside lazy/runtime loaders
        const allStaticRequires = [...src.matchAll(/\brequire\(["']([^"']+)["']\)/g)].map(
            (m) => m[1],
        );
        // Optional peer deps are loaded lazily inside loadKnownPeerDep(), and
        // @jridgewell/remapping and @jridgewell/trace-mapping are loaded via workerRequire() after
        // bootstrap.
        const forbiddenTopLevel = allStaticRequires.filter(
            (name) =>
                !builtinModules.includes(name) &&
                !['@babel/parser', '@babel/traverse', '@babel/types', 'magic-string'].includes(
                    name,
                ),
        );
        expect(forbiddenTopLevel).toEqual([]);
    });

    it('matches inline instrumentFile output and source map composition through TransformWorkerPool', async () => {
        const initData: LiveDebuggerWorkerInitData = {
            honorSkipComments: true,
            functionTypes: undefined,
            namedOnly: true,
            minFunctionSize: 0,
            exportedOnlyDepth: undefined,
            decorators: 'legacy',
            exceptionReplay: false,
        };

        const pool = new TransformWorkerPool<
            LiveDebuggerWorkerInitData,
            LiveDebuggerWorkerTask,
            InstrumentFileResult
        >({
            workerScriptPath: builtWorkerPath,
            issuerPath: __filename,
            initData,
            size: 2,
        });

        const instrumentedTask: LiveDebuggerWorkerTask = {
            code: 'export function greet(name) {\n  const msg = "hello " + name;\n  return msg;\n}\n',
            filePath: '/repo/src/greet.js',
            repositoryRoot: '/repo',
            hasUndefinedTopLevelThis: false,
            instrument: true,
            collectSymbols: true,
            supportsOptionalChaining: true,
        };
        const unchangedTask: LiveDebuggerWorkerTask = {
            code: 'export const VERSION = "1.0.0";\n',
            filePath: '/repo/src/version.js',
            repositoryRoot: '/repo',
            hasUndefinedTopLevelThis: false,
            instrument: true,
            collectSymbols: true,
            supportsOptionalChaining: true,
        };
        const originalExcluded =
            '\n\n\n\n\n\n\n\n\nexport function excludedHelper(x) {\n  return x + 1;\n}\n';
        const excludedMagic = new MagicString(originalExcluded);
        excludedMagic.remove(0, 9);
        const symbolOnlyTask: LiveDebuggerWorkerTask = {
            code: excludedMagic.toString(),
            filePath: '/repo/src/excluded.js',
            repositoryRoot: '/repo',
            hasUndefinedTopLevelThis: false,
            instrument: false,
            collectSymbols: true,
            supportsOptionalChaining: true,
            inputMap: excludedMagic
                .generateMap({ hires: true, source: 'src/excluded.js' })
                .toString(),
        };
        const traceMapping = { TraceMap, decodedMappings, traceSegment };

        try {
            const [workerInstrumented, workerUnchanged, workerSymbolOnly] = await Promise.all([
                pool.run(instrumentedTask),
                pool.run(unchangedTask),
                pool.run(symbolOnlyTask),
            ]);

            const inlineInstrumented = instrumentFile(
                instrumentedTask,
                initData,
                remapping,
                traceMapping,
            );
            const inlineUnchanged = instrumentFile(
                unchangedTask,
                initData,
                remapping,
                traceMapping,
            );
            const inlineSymbolOnly = instrumentFile(
                symbolOnlyTask,
                initData,
                remapping,
                traceMapping,
            );

            expect(workerInstrumented).toEqual(inlineInstrumented);
            expect(workerInstrumented.unchanged).toBe(false);
            expect(workerUnchanged).toEqual(inlineUnchanged);
            expect(workerUnchanged.unchanged).toBe(true);
            expect(workerSymbolOnly).toEqual(inlineSymbolOnly);
            expect(workerSymbolOnly.unchanged).toBe(true);
            expect(workerSymbolOnly.uninstrumentedFunctions).toEqual([
                {
                    readableId: 'src/excluded.js;excludedHelper',
                    start: { line: 10, column: 34 },
                    end: { line: 12, column: 0 },
                    parentReadableId: undefined,
                },
            ]);
        } finally {
            await pool.terminateAll();
        }
    });
});
