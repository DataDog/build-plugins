// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputFile, rm } from '@dd/core/helpers/fs';
import { isInsideDirectory } from '@dd/live-debugger-plugin/transform/functionIdPath';
import os from 'os';
import path from 'path';

import type { CommandSpec, RunCommand } from '../types';
import { INSTRUMENTED_VARIANTS } from '../types';

import {
    allowLiveDebuggerWithEsbuild,
    containsLinkReference,
    createWebUiPhase,
    webUiTarget,
} from './web-ui';

describe('web-ui canary target', () => {
    test('should detect nested Yarn link and portal references', () => {
        expect(
            containsLinkReference({
                resolutions: {
                    package: 'link:/tmp/package',
                },
            }),
        ).toBe(true);
        expect(
            containsLinkReference({
                resolutions: ['portal:/tmp/package'],
            }),
        ).toBe(true);
        expect(
            containsLinkReference({
                resolutions: {
                    package: 'npm:1.0.0',
                },
            }),
        ).toBe(false);
    });

    test('should vary only Live Debugger settings between builds', () => {
        const phase = createWebUiPhase('main');
        const control = phase.getBuildCommand('/web-ui', 'control');
        const allFunctions = phase.getBuildCommand('/web-ui', 'all-functions');
        const namedOnly = phase.getBuildCommand('/web-ui', 'named-only');

        expect(control.env).toEqual({
            ...allFunctions.env,
            BUILD_PLUGIN_LIVE_DEBUGGER: 'false',
        });
        expect(namedOnly.env).toEqual({
            ...allFunctions.env,
            BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY: 'true',
        });
        expect(allFunctions.env?.BUILD_PLUGIN_LIVE_DEBUGGER).toBe('true');
        expect(allFunctions.env?.BUILD_PLUGIN_LIVE_DEBUGGER_NAMED_ONLY).toBe('false');
        expect(allFunctions.env).not.toHaveProperty('BUILD_PLUGIN_LIVE_DEBUGGER_INCLUDE');
        expect(allFunctions.env).not.toHaveProperty('BUILD_PLUGIN_LIVE_DEBUGGER_EXCLUDE');
    });

    test('should keep validation outside the timed build', () => {
        const phase = createWebUiPhase('main');
        const build = phase.getBuildCommand('/web-ui', 'control');
        const validation = phase.getValidationCommand?.('/web-ui', 'control');

        expect(build.args).toEqual(expect.arrayContaining(['--clean', '--no-validate']));
        expect(validation?.args).toEqual(expect.arrayContaining(['--no-build', '--validate']));
    });

    test.each(INSTRUMENTED_VARIANTS)(
        'should have the %s build write its symbols outside the Rspack output directory',
        (variant) => {
            const phase = createWebUiPhase('federated');
            const symbolsPath = phase.getSymbolsPath('/web-ui', variant);

            // build-spa sets Rspack's output path to public/static, which Live Debugger
            // checks, and writes every entry and chunk below it.
            const isInOutput = isInsideDirectory(symbolsPath, '/web-ui/public/static');

            expect(isInOutput).toBe(false);
        },
    );

    test('should use the dynamic split-deploys preset for the federated phase', () => {
        const phase = createWebUiPhase('federated');
        const build = phase.getBuildCommand('/web-ui', 'all-functions');

        expect(build.args).toEqual(
            expect.arrayContaining(['--split-deploys', '--entry-preset=split-deploys']),
        );
    });

    const bundlerCases = [
        {
            description: 'build the main entries with Rspack in the main phase',
            phaseId: 'main' as const,
            expected: {
                buildTool: 'rspack',
                bundler: '--bundler=rspack',
                entries:
                    '--entries=spa-rspack,react-core-rspack,dd-login-rspack,embed-rspack,polyfills-rspack,spa-internal-rspack,snapshot-print-rspack',
            },
        },
        {
            description: 'build the main entries with esbuild in the esbuild phase',
            phaseId: 'esbuild' as const,
            expected: {
                buildTool: 'esbuild',
                bundler: '--bundler=esbuild',
                entries:
                    '--entries=spa-esbuild,react-core-esbuild,dd-login-esbuild,embed-esbuild,polyfills-esbuild,spa-internal-esbuild,snapshot-print-esbuild',
            },
        },
    ];

    test.each(bundlerCases)('should $description', ({ phaseId, expected }) => {
        const phase = createWebUiPhase(phaseId);
        const build = phase.getBuildCommand('/web-ui', 'all-functions');

        expect(phase.buildTool).toBe(expected.buildTool);
        expect(build.args).toEqual(expect.arrayContaining([expected.bundler, expected.entries]));
    });

    // The shape of configBuildPlugin's condition in web-ui's build-plugin.ts.
    const WEB_UI_CONFIG = [
        'const liveDebugger =',
        "    plugins.includes('liveDebugger') &&",
        "    (bundler === 'rspack' || liveDebuggerOverrides)",
        '        ? getLiveDebuggerConfig(liveDebuggerOverrides)',
        '        : undefined;',
    ].join('\n');

    test('should let web-ui turn Live Debugger on with any bundler', () => {
        expect(allowLiveDebuggerWithEsbuild(WEB_UI_CONFIG)).toBe(
            [
                'const liveDebugger =',
                "    plugins.includes('liveDebugger') &&",
                '    (true)',
                '        ? getLiveDebuggerConfig(liveDebuggerOverrides)',
                '        : undefined;',
            ].join('\n'),
        );
    });

    const unexpectedConfigCases = [
        {
            description: 'reject a config without the Rspack-or-overrides condition',
            config: [
                'const liveDebugger =',
                "    bundler === 'rspack' && plugins.includes('liveDebugger')",
                '        ? getLiveDebuggerConfig()',
                '        : undefined;',
            ].join('\n'),
            expected: 'found 0',
        },
        {
            description: 'reject a config with several Rspack-or-overrides conditions',
            config: [
                "const a = bundler === 'rspack' || liveDebuggerOverrides;",
                "const b = bundler === 'rspack' || liveDebuggerOverrides;",
            ].join('\n'),
            expected: 'found 2',
        },
    ];

    test.each(unexpectedConfigCases)('should $description', ({ config, expected }) => {
        expect(() => allowLiveDebuggerWithEsbuild(config)).toThrow(expected);
    });
});

describe('web-ui canary target setup', () => {
    const testRoot = path.resolve(os.tmpdir(), `build-plugins-canary-web-ui-${process.pid}`);
    const buildPluginsRoot = path.resolve(testRoot, 'build-plugins');
    const webUiRoot = path.resolve(testRoot, 'web-ui');
    const esbuildPluginPath = path.resolve(buildPluginsRoot, 'packages/published/esbuild-plugin');
    const rspackPluginPath = path.resolve(buildPluginsRoot, 'packages/published/rspack-plugin');
    const publishedPackageJsonPaths = [
        path.resolve(esbuildPluginPath, 'package.json'),
        path.resolve(rspackPluginPath, 'package.json'),
    ];

    beforeEach(async () => {
        for (const packageJsonPath of publishedPackageJsonPaths) {
            await outputFile(packageJsonPath, '{}');
        }
        await outputFile(path.resolve(webUiRoot, 'package.json'), '{}');
        await outputFile(path.resolve(webUiRoot, 'yarn.lock'), '');
    });

    afterEach(async () => {
        await rm(testRoot);
    });

    test('should install the linked packages into web-ui before any build', async () => {
        const commands: CommandSpec[] = [];
        const runCommand: RunCommand = async (spec) => {
            commands.push(spec);
            // prepare-link marks each published package it prepares.
            if (spec.args.join(' ') === 'cli prepare-link') {
                for (const packageJsonPath of publishedPackageJsonPaths) {
                    await outputFile(packageJsonPath, '{"previousExports":{}}');
                }
            }
            return { durationMs: 0, exitCode: 0, output: '', signal: null };
        };

        await webUiTarget.setup({
            buildPluginsRoot,
            phaseIds: ['main'],
            registerCleanup: () => undefined,
            root: webUiRoot,
            runCommand,
        });

        // On CI, Yarn 6 refuses the install a build would otherwise run to add the
        // link's portal overrides to yarn.lock.
        const webUiCommands = commands
            .filter((spec) => spec.cwd === webUiRoot)
            .map((spec) => spec.args);
        expect(webUiCommands).toEqual([
            ['link', '-Ap', esbuildPluginPath, rspackPluginPath],
            ['install', '--no-immutable', '--mode=skip-build'],
        ]);
    });
});
