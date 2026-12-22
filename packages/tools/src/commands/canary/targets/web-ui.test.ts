// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { outputFile, rm } from '@dd/core/helpers/fs';
import { isInsideDirectory } from '@dd/live-debugger-plugin/transform/functionIdPath';
import os from 'os';
import path from 'path';

import type { Cleanup, CommandSpec, RunCommand } from '../types';
import { INSTRUMENTED_VARIANTS } from '../types';

import {
    allowLiveDebuggerWithEsbuild,
    containsLinkReference,
    createWebUiPhase,
    webUiTarget,
} from './web-ui';

const TMP_DIRECTORY = os.tmpdir();
const TEST_ROOT = path.resolve(TMP_DIRECTORY, `build-plugins-canary-web-ui-${process.pid}`);

const withEnv = async <T>(
    overrides: Record<string, string | undefined>,
    run: () => Promise<T> | T,
): Promise<T> => {
    const previous = new Map<string, string | undefined>();
    for (const [key, value] of Object.entries(overrides)) {
        previous.set(key, process.env[key]);
        if (value === undefined) {
            delete process.env[key];
        } else {
            process.env[key] = value;
        }
    }
    try {
        return await run();
    } finally {
        for (const [key, value] of previous) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    }
};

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

    test('should let web-ui turn Live Debugger on with any bundler', () => {
        const config = [
            'const liveDebugger =',
            "    plugins.includes('liveDebugger') &&",
            "    (bundler === 'rspack' || liveDebuggerOverrides)",
            '        ? getLiveDebuggerConfig(liveDebuggerOverrides)',
            '        : undefined;',
        ].join('\n');

        expect(allowLiveDebuggerWithEsbuild(config)).toBe(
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

    test('should strip parent Yarn shims from web-ui build and validation commands', async () => {
        const shimFolder = '/tmp/xfs-inner';
        const outerShimFolder = '/tmp/xfs-outer';
        const yarnSwitchBin = '/home/ci/.yarn/switch/bin';
        const cleanPath = [yarnSwitchBin, '/usr/bin'].join(path.delimiter);
        const yarnPath = [shimFolder, outerShimFolder, yarnSwitchBin, '/usr/bin'].join(
            path.delimiter,
        );

        await withEnv(
            {
                BERRY_BIN_FOLDER: shimFolder,
                PATH: yarnPath,
                PROJECT_CWD: '/builds/build-plugins',
                YARNSW_DETECTED_ROOT: '/builds/build-plugins',
                npm_execpath: `${shimFolder}/yarn`,
            },
            () => {
                const phase = createWebUiPhase('main');
                const build = phase.getBuildCommand('/web-ui', 'all-functions');
                const validation = phase.getValidationCommand?.('/web-ui', 'all-functions');

                const strippedKeys = [
                    'BERRY_BIN_FOLDER',
                    'PROJECT_CWD',
                    'YARNSW_DETECTED_ROOT',
                    'npm_execpath',
                ];
                for (const spec of [build, validation]) {
                    const env = spec?.env;
                    expect(env?.PATH).toBe(cleanPath);
                    for (const key of strippedKeys) {
                        expect(env !== undefined && key in env).toBe(true);
                        expect(env?.[key]).toBeUndefined();
                    }
                }
            },
        );
    });

    test('should strip parent Yarn shims for web-ui install, setup and cleanup commands only', async () => {
        await rm(TEST_ROOT);
        const buildPluginsRoot = path.resolve(TEST_ROOT, 'build-plugins');
        const webUiRoot = path.resolve(TEST_ROOT, 'web-ui');
        const publishedPackagePath = path.resolve(
            buildPluginsRoot,
            'packages/published/rspack-plugin/package.json',
        );
        const webUiPackagePath = path.resolve(webUiRoot, 'package.json');
        const webUiLockfilePath = path.resolve(webUiRoot, 'yarn.lock');
        await outputFile(publishedPackagePath, '{"name":"@datadog/rspack-plugin"}\n');
        await outputFile(webUiPackagePath, '{"name":"web-ui"}\n');
        await outputFile(webUiLockfilePath, '# lockfile\n');

        const shimFolder = '/tmp/xfs-inner';
        const yarnSwitchBin = '/home/ci/.yarn/switch/bin';
        const cleanPath = [yarnSwitchBin, '/usr/bin'].join(path.delimiter);
        const yarnPath = [shimFolder, yarnSwitchBin, '/usr/bin'].join(path.delimiter);

        const commands: CommandSpec[] = [];
        const cleanups: Cleanup[] = [];
        const runCommand: RunCommand = async (spec) => {
            commands.push(spec);
            if (spec.label === 'prepare published package exports') {
                await outputFile(
                    publishedPackagePath,
                    '{"name":"@datadog/rspack-plugin","previousExports":{}}\n',
                );
            }
            return { durationMs: 1, exitCode: 0, output: '', signal: null };
        };

        try {
            await withEnv(
                {
                    BERRY_BIN_FOLDER: shimFolder,
                    PATH: yarnPath,
                    PROJECT_CWD: buildPluginsRoot,
                },
                async () => {
                    const context = {
                        buildPluginsRoot,
                        phaseIds: ['main'],
                        registerCleanup: (cleanup: Cleanup) => {
                            cleanups.push(cleanup);
                        },
                        root: webUiRoot,
                        runCommand,
                    };
                    await webUiTarget.install(context);
                    await webUiTarget.setup(context);
                    for (const cleanup of [...cleanups].reverse()) {
                        await cleanup.run();
                    }
                },
            );
        } finally {
            await rm(TEST_ROOT);
        }

        const webUiCommands = commands.filter((spec) => spec.cwd === webUiRoot);
        const buildPluginsCommands = commands.filter((spec) => spec.cwd === buildPluginsRoot);

        const webUiLabels = webUiCommands.map((spec) => spec.label);
        expect(webUiLabels).toEqual([
            'install web-ui dependencies',
            'link local build plugins into web-ui',
            'install linked build plugins into web-ui',
            'unlink build plugins from web-ui',
            'restore web-ui dependency state',
        ]);
        const strippedKeys = ['BERRY_BIN_FOLDER', 'PROJECT_CWD'];
        for (const spec of webUiCommands) {
            const env = spec.env;
            expect(env?.PATH).toBe(cleanPath);
            for (const key of strippedKeys) {
                expect(env !== undefined && key in env).toBe(true);
                expect(env?.[key]).toBeUndefined();
            }
        }
        expect(buildPluginsCommands.length).toBeGreaterThan(0);
        for (const spec of buildPluginsCommands) {
            expect(spec.env).toBeUndefined();
        }
    });
});
