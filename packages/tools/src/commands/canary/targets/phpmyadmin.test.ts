// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputFile, outputJson, rm } from '@dd/core/helpers/fs';
import os from 'os';
import path from 'path';

import { LIVE_DEBUGGER_ENV, NAMED_ONLY_ENV } from '../published-plugin';
import type { CanaryPhase } from '../types';

import { createPhpMyAdminPhase } from './phpmyadmin';

const TEST_ROOT = path.resolve(os.tmpdir(), `build-plugins-canary-phpmyadmin-${process.pid}`);
const PHPMYADMIN_ROOT = '/phpmyadmin';
const OUTPUT_ROOT = '/phpmyadmin/build/live-debugger-canary/app';
const MAIN_FILE = 'resources/js/main.ts';
const MAIN_SOURCE = `webpack://phpmyadmin/./${MAIN_FILE}`;
const MAIN_CONTENT = "import $ from 'jquery';\n\nconst onLoad = function (): void {};";

// A function as Live Debugger instruments it, with the given function ID.
const getInstrumentedFunction = (functionId: string): string => {
    return [
        'function f() {',
        `  let $dd_p = globalThis.$dd_probes !== void 0 && $dd_probes('${functionId}');`,
        '  try { return 1; } catch ($dd_e) { if ($dd_p) $dd_throw($dd_p, $dd_e); throw $dd_e; }',
        '}',
    ].join('\n');
};

// Writes phpMyAdmin's main file, and an instrumented chunk of the named-only
// build whose source map shows `mappedContent` for it. Returns the chunk's path.
const writeNamedOnlyBuild = async (phase: CanaryPhase, mappedContent: string): Promise<string> => {
    await rm(TEST_ROOT);
    const mainPath = path.resolve(TEST_ROOT, MAIN_FILE);
    await outputFile(mainPath, MAIN_CONTENT);

    const [outputRoot] = phase.getArtifactSpec(TEST_ROOT, 'named-only').roots;
    if (!outputRoot) {
        throw new Error('The named-only build has no output directory.');
    }
    const chunkPath = path.resolve(outputRoot, 'main.js');
    const chunk = getInstrumentedFunction('k3J9xQ2mZ8aB');
    await outputFile(chunkPath, chunk);
    await outputJson(`${chunkPath}.map`, {
        version: 3,
        sources: [MAIN_SOURCE],
        sourcesContent: [mappedContent],
        mappings: '',
    });
    return chunkPath;
};

describe('phpMyAdmin canary target', () => {
    afterAll(async () => {
        await rm(TEST_ROOT);
    });

    test('should vary only Live Debugger settings and output paths between builds', () => {
        const phase = createPhpMyAdminPhase(PHPMYADMIN_ROOT);
        const control = phase.getBuildCommand(PHPMYADMIN_ROOT, 'control');
        const allFunctions = phase.getBuildCommand(PHPMYADMIN_ROOT, 'all-functions');
        const namedOnly = phase.getBuildCommand(PHPMYADMIN_ROOT, 'named-only');
        const controlArgs = control.args.join(' ');
        const allFunctionsArgs = allFunctions.args.join(' ');
        const namedOnlyArgs = namedOnly.args.join(' ');
        const expectedControlArgs = namedOnlyArgs.replace('/named-only/', '/control/');
        const expectedAllFunctionsArgs = namedOnlyArgs.replace('/named-only/', '/all-functions/');

        expect(control.env).toEqual({
            ...allFunctions.env,
            [LIVE_DEBUGGER_ENV]: 'false',
        });
        expect(namedOnly.env).toEqual({
            ...allFunctions.env,
            [NAMED_ONLY_ENV]: 'true',
        });
        expect(allFunctions.env).toMatchObject({
            [LIVE_DEBUGGER_ENV]: 'true',
            [NAMED_ONLY_ENV]: 'false',
        });
        expect(controlArgs).toBe(expectedControlArgs);
        expect(allFunctionsArgs).toBe(expectedAllFunctionsArgs);
    });

    test('should measure the directory each variant builds into', () => {
        const phase = createPhpMyAdminPhase(PHPMYADMIN_ROOT);
        const build = phase.getBuildCommand(PHPMYADMIN_ROOT, 'named-only');
        const artifacts = phase.getArtifactSpec(PHPMYADMIN_ROOT, 'named-only');
        const outputPathIndex = build.args.indexOf('--output-path');
        const outputPath = build.args[outputPathIndex + 1];

        expect(outputPathIndex).toBeGreaterThan(-1);
        // webpack-cli only takes an absolute output path.
        expect(outputPath).toBe(`${OUTPUT_ROOT}/named-only/js`);
        expect(artifacts.roots).toEqual([outputPath]);
    });

    test("should check the source maps against phpMyAdmin's files", async () => {
        const phase = createPhpMyAdminPhase(TEST_ROOT);
        const chunkPath = await writeNamedOnlyBuild(phase, 'var onLoad = function () {};');

        const assertion = phase.assertArtifacts?.([chunkPath], 'named-only');

        await expect(assertion).rejects.toThrow(`shows other content for ${MAIN_SOURCE}`);
    });

    test("should accept source maps that show phpMyAdmin's files as they are", async () => {
        const phase = createPhpMyAdminPhase(TEST_ROOT);
        const chunkPath = await writeNamedOnlyBuild(phase, MAIN_CONTENT);

        const assertion = phase.assertArtifacts?.([chunkPath], 'named-only');

        await expect(assertion).resolves.toBeUndefined();
    });

    test('should require a function from a TypeScript file in the symbols', async () => {
        await rm(TEST_ROOT);
        const phase = createPhpMyAdminPhase(TEST_ROOT);
        const symbolsPath = phase.getSymbolsPath(TEST_ROOT, 'named-only');
        const symbols = {
            language: 'browser',
            scopes: [{ scope_type: 'MODULE', name: MAIN_FILE, source_file: MAIN_FILE }],
        };
        await outputJson(symbolsPath, symbols);

        const assertion = phase.assertSymbols?.(symbolsPath);

        await expect(assertion).rejects.toThrow('contain no function from a .ts file');
    });
});
