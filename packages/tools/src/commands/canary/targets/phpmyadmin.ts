// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { existsSync, outputFile, rm } from '@dd/core/helpers/fs';
import { ROOT } from '@dd/tools/constants';
import path from 'path';

import type { LiveDebuggerExpectations } from '../assertions/live-debugger';
import {
    assertLiveDebuggerBuildOutput,
    assertSymbolsIncludeFileExtension,
} from '../assertions/live-debugger';
import { assertSourceMapsShowSources } from '../assertions/source-maps';
import { getTargetCommandEnvironment } from '../environment';
import { readFiles, readJsonObject, restoreSnapshots } from '../files';
import {
    assertInstrumentedArtifacts,
    getLiveDebuggerBuildEnvironment,
    hasDependency,
    packPublishedPlugin,
} from '../published-plugin';
import { CanaryCommandError, runCheckedCommand } from '../runner';
import type {
    ArtifactSpec,
    CanaryPhase,
    CanaryTarget,
    CanaryVariant,
    CommandSpec,
    InstrumentedVariant,
    TargetSetupContext,
} from '../types';
import { getCanaryWebpackConfig, WEBPACK_PACKAGE } from '../webpack-plugin';

const TARGET_ID = 'phpmyadmin';
const PHPMYADMIN_PACKAGE_NAME = 'phpmyadmin';
const PHPMYADMIN_PACKAGE_JSON = 'package.json';
const PHPMYADMIN_LOCKFILE = 'yarn.lock';
const PHPMYADMIN_DEPENDENCIES = 'node_modules';
const APP_CONFIG = 'webpack.config.cjs';
const BASE_CONFIG_SPECIFIER = `./${APP_CONFIG}`;
const CANARY_CONFIG = 'webpack.config.live-debugger-canary.mjs';
// phpMyAdmin's .gitignore covers `/build/`.
const CANARY_OUTPUT_DIRECTORY = 'build/live-debugger-canary';
const OUTPUT_SUBDIRECTORY = 'js';
const JAVASCRIPT_PATTERNS = ['**/*.js'];
const PHASE_ID = 'app';

// phpMyAdmin's config also exports a configuration that only compiles the
// themes' stylesheets. The canary leaves it out: it has no code for Live
// Debugger, and an instance of the plugin in it would write its own, empty,
// symbols to the same path as the JavaScript build's.
const STYLESHEET_CONFIG_NAME = 'CSS';

// Webpack's names for the sources of phpMyAdmin's own TypeScript, such as
// `webpack://phpmyadmin/./resources/js/main.ts`, capturing the file's path.
const FIRST_PARTY_SOURCE = /^webpack:\/\/[^/]*\/\.\/(resources\/js\/[^?]+)/;
const TYPESCRIPT_FILE_EXTENSION = '.ts';
// Written next to each instrumented variant's output directory: Live Debugger
// refuses to write its symbols inside the output directory, and the canary
// doesn't measure them there.
const SYMBOLS_FILE = 'live-debugger-symbols.json';

// phpMyAdmin builds with `devtool: 'source-map'`.
const LIVE_DEBUGGER_EXPECTATIONS: LiveDebuggerExpectations = {
    exceptionReplay: false,
    sourceMaps: true,
};

// phpMyAdmin runs its whole build after every install, from a postinstall
// script. The canary builds on its own, and phpMyAdmin's dependencies work
// without their install scripts, so every install skips them.
const YARN_INSTALL_ARGS = ['install', '--frozen-lockfile', '--ignore-scripts'];

const getVariantDirectory = (root: string, variant: CanaryVariant): string => {
    return path.resolve(root, CANARY_OUTPUT_DIRECTORY, PHASE_ID, variant);
};

const getOutputDirectory = (root: string, variant: CanaryVariant): string => {
    const variantDirectory = getVariantDirectory(root, variant);
    return path.resolve(variantDirectory, OUTPUT_SUBDIRECTORY);
};

const getSymbolsPath = (root: string, variant: InstrumentedVariant): string => {
    const variantDirectory = getVariantDirectory(root, variant);
    return path.resolve(variantDirectory, SYMBOLS_FILE);
};

const getArtifactSpec = (root: string, variant: CanaryVariant): ArtifactSpec => {
    return {
        roots: [getOutputDirectory(root, variant)],
        patterns: JAVASCRIPT_PATTERNS,
    };
};

const getBuildCommand = (root: string, variant: CanaryVariant): CommandSpec => {
    const outputDirectory = getOutputDirectory(root, variant);
    return {
        command: 'yarn',
        // webpack-cli takes an absolute output path. phpMyAdmin's config sets no
        // `output.clean`, so --output-clean removes an earlier run's files. Its
        // CopyPlugin and ts-loader still write vendor files to public/js/vendor
        // and type declarations to build/js, which phpMyAdmin's .gitignore covers
        // and the canary doesn't measure.
        args: [
            'build',
            '--config',
            CANARY_CONFIG,
            '--output-path',
            outputDirectory,
            '--output-clean',
        ],
        cwd: root,
        env: getLiveDebuggerBuildEnvironment(variant),
        label: `${PHASE_ID} ${variant} build`,
    };
};

export const createPhpMyAdminPhase = (root: string): CanaryPhase => {
    return {
        id: PHASE_ID,
        buildTool: 'webpack',
        localPackages: [WEBPACK_PACKAGE],
        getArtifactSpec,
        getBuildCommand,
        assertBuildOutput: (result, variant) => {
            assertLiveDebuggerBuildOutput(result, variant, LIVE_DEBUGGER_EXPECTATIONS);
        },
        // phpMyAdmin builds through ts-loader and then babel-loader, so Live
        // Debugger composes its map with theirs.
        assertArtifacts: async (filePaths, variant) => {
            await assertInstrumentedArtifacts(filePaths, variant, LIVE_DEBUGGER_EXPECTATIONS);
            await assertSourceMapsShowSources(filePaths, root, FIRST_PARTY_SOURCE);
        },
        getSymbolsPath,
        assertSymbols: async (symbolsPath) => {
            await assertSymbolsIncludeFileExtension(symbolsPath, TYPESCRIPT_FILE_EXTENSION);
        },
    };
};

const getInstallSpec = (root: string, label: string): CommandSpec => {
    const targetEnvironment = getTargetCommandEnvironment(process.env);
    return {
        command: 'yarn',
        args: YARN_INSTALL_ARGS,
        cwd: root,
        env: targetEnvironment,
        label,
    };
};

const installPhpMyAdmin = async ({ root, runCommand }: TargetSetupContext): Promise<void> => {
    const installSpec = getInstallSpec(root, 'install phpMyAdmin dependencies');
    await runCheckedCommand(runCommand, installSpec);
};

const preflightPhpMyAdmin = async ({ root }: TargetSetupContext): Promise<void> => {
    const packageJsonPath = path.resolve(root, PHPMYADMIN_PACKAGE_JSON);
    const appConfigPath = path.resolve(root, APP_CONFIG);
    const packageJson = existsSync(packageJsonPath)
        ? await readJsonObject(packageJsonPath)
        : undefined;
    if (packageJson?.name !== PHPMYADMIN_PACKAGE_NAME || !existsSync(appConfigPath)) {
        throw new CanaryCommandError(
            `${root} does not look like a phpMyAdmin checkout. Pass its path with --root.`,
        );
    }

    const dependenciesPath = path.resolve(root, PHPMYADMIN_DEPENDENCIES);
    if (!existsSync(dependenciesPath)) {
        throw new CanaryCommandError(
            `phpMyAdmin dependencies are not installed. Run "yarn ${YARN_INSTALL_ARGS.join(' ')}" in its checkout first, or pass --install.`,
        );
    }

    if (hasDependency(packageJson, WEBPACK_PACKAGE)) {
        throw new CanaryCommandError(
            `phpMyAdmin already depends on ${WEBPACK_PACKAGE}. Remove it before running the canary.`,
        );
    }

    const canaryConfigPath = path.resolve(root, CANARY_CONFIG);
    if (existsSync(canaryConfigPath)) {
        throw new CanaryCommandError(
            `${canaryConfigPath} already exists. Remove it before running the canary.`,
        );
    }
};

const setupPhpMyAdmin = async (context: TargetSetupContext): Promise<void> => {
    const { registerCleanup, root, runCommand } = context;
    const packageJsonPath = path.resolve(root, PHPMYADMIN_PACKAGE_JSON);
    const lockfilePath = path.resolve(root, PHPMYADMIN_LOCKFILE);
    const dependencySnapshots = await readFiles([packageJsonPath, lockfilePath]);
    const targetEnvironment = getTargetCommandEnvironment(process.env);
    const packageSpecifiers = await packPublishedPlugin(context, TARGET_ID, WEBPACK_PACKAGE);

    registerCleanup({
        name: 'phpmyadmin-dependencies',
        run: async () => {
            await restoreSnapshots(dependencySnapshots);
            const installSpec = getInstallSpec(root, 'restore phpMyAdmin dependency state');
            await runCheckedCommand(runCommand, installSpec);
        },
    });

    const addSpec: CommandSpec = {
        command: 'yarn',
        args: ['add', '--dev', '--ignore-scripts', ...packageSpecifiers],
        cwd: root,
        env: targetEnvironment,
        label: `install local ${WEBPACK_PACKAGE} into phpMyAdmin`,
    };
    await runCheckedCommand(runCommand, addSpec);

    const canaryConfigPath = path.resolve(root, CANARY_CONFIG);
    registerCleanup({
        name: 'phpmyadmin-config',
        run: async () => {
            await rm(canaryConfigPath);
        },
    });

    // phpMyAdmin's tsconfig doesn't ask for source maps, so its maps end at
    // ts-loader's output. With ts-loader's maps, as ts-loader's documentation
    // recommends, they lead back to the TypeScript files, which each build's maps
    // are checked against.
    const canaryConfig = getCanaryWebpackConfig(BASE_CONFIG_SPECIFIER, {
        skippedConfigNames: [STYLESHEET_CONFIG_NAME],
        typeScriptSourceMaps: true,
    });
    await outputFile(canaryConfigPath, `${canaryConfig}\n`);
};

export const phpMyAdminTarget: CanaryTarget = {
    id: TARGET_ID,
    repository: {
        name: 'phpmyadmin/phpmyadmin',
        branch: 'master',
    },
    // phpMyAdmin only declares a minimum version in `engines.node`, so build with
    // the newest LTS release.
    nodeVersion: 'lts/*',
    getDefaultRoot: () => path.resolve(ROOT, '../phpmyadmin'),
    getPhases: (root) => [createPhpMyAdminPhase(root)],
    install: installPhpMyAdmin,
    preflight: preflightPhpMyAdmin,
    setup: setupPhpMyAdmin,
};
