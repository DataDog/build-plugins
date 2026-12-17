// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { existsSync, mkdir, outputFile, rm } from '@dd/core/helpers/fs';
import { execFileSync } from 'child_process';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';

import {
    checkoutTarget,
    getCheckoutRef,
    getGitAuthEnvironment,
    resolveExistingCheckout,
} from './checkout';
import { StreamingCommandRunner } from './runner';
import type { CommandSpec, RunCommand, TargetRepository } from './types';

const TEST_ROOT = path.resolve(os.tmpdir(), `build-plugins-canary-checkout-${process.pid}`);
const CHECKOUT_ROOT = path.resolve(TEST_ROOT, 'checkout');
// Outside TEST_ROOT, so the commit-age tests share one origin.
const ORIGIN_ROOT = path.resolve(os.tmpdir(), `build-plugins-canary-origin-${process.pid}`);
const REPOSITORY: TargetRepository = {
    name: 'example/app',
    branch: 'main',
};
const TOKEN = 'ghs_secret-token';
const NOW = new Date('2026-01-10T00:00:00.000Z');
const THREE_DAYS_AGO = new Date('2026-01-07T00:00:00.000Z');

// Keeps the user's own git configuration out of the git tests.
const GIT_ISOLATION_ENVIRONMENT = { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1' };
const GIT_IDENTITY_ENVIRONMENT = {
    GIT_AUTHOR_EMAIL: 'canary@example.com',
    GIT_AUTHOR_NAME: 'Canary',
    GIT_COMMITTER_EMAIL: 'canary@example.com',
    GIT_COMMITTER_NAME: 'Canary',
};

const runOriginGit = (args: string[], date?: string): string => {
    const dateEnvironment = date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {};
    const output = execFileSync('git', args, {
        cwd: ORIGIN_ROOT,
        encoding: 'utf-8',
        env: {
            PATH: process.env.PATH,
            ...GIT_ISOLATION_ENVIRONMENT,
            ...GIT_IDENTITY_ENVIRONMENT,
            ...dateEnvironment,
        },
    });
    return output.trim();
};

const commitToOrigin = (message: string, date: string): void => {
    runOriginGit(['commit', '--quiet', '--allow-empty', '-m', message], date);
};

// More than the 64 commits of the first fetch after the tip, so the checkout
// needs a second one.
const COMMITS_AFTER_CUTOFF = 70;

type OriginCommits = {
    beforeCutoff: string;
    tip: string;
};

// Main's first-parent history: old, beforeCutoff, COMMITS_AFTER_CUTOFF commits
// after the 2026-01-06 cutoff, a merge and tip. The merged branch only has a
// commit from before the cutoff that is newer than beforeCutoff.
const createOrigin = async (): Promise<OriginCommits> => {
    await mkdir(ORIGIN_ROOT);
    runOriginGit(['init', '--quiet', '--initial-branch', 'main']);
    commitToOrigin('old', '2026-01-01T00:00:00Z');
    commitToOrigin('before the cutoff', '2026-01-05T00:00:00Z');
    const beforeCutoff = runOriginGit(['rev-parse', 'HEAD']);
    runOriginGit(['checkout', '--quiet', '-b', 'feature']);
    commitToOrigin('merged, before the cutoff', '2026-01-05T12:00:00Z');
    runOriginGit(['checkout', '--quiet', 'main']);
    for (let index = 1; index <= COMMITS_AFTER_CUTOFF; index += 1) {
        const dateMs = Date.UTC(2026, 0, 7, 0, index);
        const date = new Date(dateMs).toISOString();
        commitToOrigin(`after the cutoff ${index}`, date);
    }
    runOriginGit(['merge', '--quiet', '--no-ff', '-m', 'merge', 'feature'], '2026-01-09T00:00:00Z');
    commitToOrigin('tip', '2026-01-10T00:00:00Z');
    const tip = runOriginGit(['rev-parse', 'HEAD']);
    return { beforeCutoff, tip };
};

// Runs real git commands, with the GitHub URL of REPOSITORY pointing to ORIGIN_ROOT.
const createLocalGitRunner = (specs: CommandSpec[]): RunCommand => {
    const commandRunner = new StreamingCommandRunner();
    const remoteUrl = `https://github.com/${REPOSITORY.name}.git`;
    const originUrl = pathToFileURL(ORIGIN_ROOT).href;
    return (spec) => {
        specs.push(spec);
        const env = {
            ...spec.env,
            ...GIT_ISOLATION_ENVIRONMENT,
            GIT_CONFIG_COUNT: '1',
            GIT_CONFIG_KEY_0: `url.${originUrl}.insteadOf`,
            GIT_CONFIG_VALUE_0: remoteUrl,
        };
        return commandRunner.run({ ...spec, env });
    };
};

// Leaves out the arguments every fetch has.
const COMMON_FETCH_ARGS = ['fetch', '--no-tags', 'origin'];

const getFetchArgs = (specs: CommandSpec[]): string[] => {
    const fetchSpecs = specs.filter((spec) => spec.args[0] === 'fetch');
    return fetchSpecs.map((spec) => {
        const args = spec.args.filter((arg) => !COMMON_FETCH_ARGS.includes(arg));
        return args.join(' ');
    });
};

describe('canary checkout', () => {
    beforeEach(async () => {
        await rm(TEST_ROOT);
    });

    afterAll(async () => {
        await rm(TEST_ROOT);
    });

    const refCases = [
        {
            description: 'use the newest commit on the tracked branch that is 3 days old',
            repository: REPOSITORY,
            override: undefined,
            expected: { ref: 'main', committedBefore: THREE_DAYS_AGO },
        },
        {
            description: 'prefer a temporary pin over the branch, as is',
            repository: { ...REPOSITORY, pin: { commit: 'abc123', reason: 'Upstream is broken.' } },
            override: undefined,
            expected: { ref: 'abc123', committedBefore: undefined },
        },
        {
            description: 'prefer a manual override over a pin, as is',
            repository: { ...REPOSITORY, pin: { commit: 'abc123', reason: 'Upstream is broken.' } },
            override: 'release',
            expected: { ref: 'release', committedBefore: undefined },
        },
        {
            description: 'check out the tracked branch as is when it is the manual override',
            repository: REPOSITORY,
            override: 'main',
            expected: { ref: 'main', committedBefore: undefined },
        },
    ];

    test.each(refCases)('should $description', ({ repository, override, expected }) => {
        const checkoutRef = getCheckoutRef(repository, override, NOW);

        expect(checkoutRef).toEqual(expected);
    });

    test('should pass no git configuration without a token', () => {
        const environment = getGitAuthEnvironment(undefined);

        expect(environment).toEqual({});
    });

    test('should fetch one commit, retry a failed fetch, and keep the token out of commands', async () => {
        const specs: CommandSpec[] = [];
        let fetchAttempts = 0;
        const runCommand: RunCommand = async (spec) => {
            specs.push(spec);
            const isFetch = spec.args[0] === 'fetch';
            if (isFetch) {
                fetchAttempts += 1;
            }
            const failed = isFetch && fetchAttempts === 1;
            const output = spec.args[0] === 'rev-parse' ? '0123abcd\n' : '';
            return { durationMs: 1, exitCode: failed ? 128 : 0, output, signal: null };
        };

        const commit = await checkoutTarget({
            committedBefore: undefined,
            networkRetryDelaysMs: [0, 0],
            ref: 'main',
            repository: REPOSITORY,
            root: CHECKOUT_ROOT,
            runCommand,
            token: TOKEN,
        });

        expect(commit).toBe('0123abcd');
        expect(existsSync(CHECKOUT_ROOT)).toBe(true);
        const commands = specs.map((spec) => spec.args.join(' '));
        expect(commands).toEqual([
            'init --quiet',
            'remote add origin https://github.com/example/app.git',
            'fetch --depth 1 --no-tags origin main',
            'fetch --depth 1 --no-tags origin main',
            'checkout --quiet --detach FETCH_HEAD',
            'rev-parse HEAD',
        ]);
        const fetchEnvironment = specs[2]?.env ?? {};
        const credentials = Buffer.from(`x-access-token:${TOKEN}`).toString('base64');
        expect(fetchEnvironment.GIT_CONFIG_VALUE_0).toBe(`AUTHORIZATION: basic ${credentials}`);
        const serializedSpecs = JSON.stringify(specs);
        expect(serializedSpecs).not.toContain(TOKEN);
        const otherEnvironments = specs.filter((spec) => spec.args[0] !== 'fetch');
        expect(otherEnvironments.every((spec) => !spec.env?.GIT_CONFIG_COUNT)).toBe(true);
    });

    test('should refuse to reuse a non-empty directory', async () => {
        const existingFile = path.resolve(CHECKOUT_ROOT, 'package.json');
        await outputFile(existingFile, '{}');
        const runCommand = jest.fn<ReturnType<RunCommand>, Parameters<RunCommand>>();

        const promise = checkoutTarget({
            committedBefore: undefined,
            networkRetryDelaysMs: [],
            ref: 'main',
            repository: REPOSITORY,
            root: CHECKOUT_ROOT,
            runCommand,
            token: undefined,
        });

        await expect(promise).rejects.toThrow('is not empty');
        expect(runCommand).not.toHaveBeenCalled();
    });

    describe('on the tracked branch', () => {
        let commits: OriginCommits;

        beforeAll(async () => {
            await rm(ORIGIN_ROOT);
            commits = await createOrigin();
        });

        afterAll(async () => {
            await rm(ORIGIN_ROOT);
        });

        const commitAgeCases = [
            {
                description:
                    'fetch deeper until the first-parent history reaches a commit before the cutoff',
                committedBefore: '2026-01-06T00:00:00.000Z',
                expectedCommit: 'beforeCutoff' as const,
                expectedFetches: ['--depth 1 main', '--depth 64 tip', '--depth 128 tip'],
            },
            {
                description:
                    'check out the tip without fetching more history when it is old enough',
                committedBefore: '2026-01-11T00:00:00.000Z',
                expectedCommit: 'tip' as const,
                expectedFetches: ['--depth 1 main'],
            },
        ];

        test.each(commitAgeCases)(
            'should $description',
            async ({ committedBefore, expectedCommit, expectedFetches }) => {
                const specs: CommandSpec[] = [];
                const runCommand = createLocalGitRunner(specs);
                const cutoff = new Date(committedBefore);

                const commit = await checkoutTarget({
                    committedBefore: cutoff,
                    networkRetryDelaysMs: [],
                    ref: 'main',
                    repository: REPOSITORY,
                    root: CHECKOUT_ROOT,
                    runCommand,
                    token: undefined,
                });

                // Deeper fetches ask for the tip's SHA, not the branch, which can move.
                const fetchArgs = getFetchArgs(specs).map((args) =>
                    args.replace(commits.tip, 'tip'),
                );
                expect(commit).toBe(commits[expectedCommit]);
                expect(fetchArgs).toEqual(expectedFetches);
            },
        );

        test('should fail when the whole branch is newer than the cutoff', async () => {
            const runCommand = createLocalGitRunner([]);
            const cutoff = new Date('2025-12-01T00:00:00.000Z');

            const promise = checkoutTarget({
                committedBefore: cutoff,
                networkRetryDelaysMs: [],
                ref: 'main',
                repository: REPOSITORY,
                root: CHECKOUT_ROOT,
                runCommand,
                token: undefined,
            });

            await expect(promise).rejects.toThrow(
                'example/app main has no commit from before 2025-12-01T00:00:00.000Z.',
            );
        });
    });

    test('should resolve the commit of an existing checkout without fetching', async () => {
        await mkdir(path.resolve(CHECKOUT_ROOT, '.git'));
        const specs: CommandSpec[] = [];
        const runCommand: RunCommand = async (spec) => {
            specs.push(spec);
            return { durationMs: 1, exitCode: 0, output: '0123abcd\n', signal: null };
        };

        const commit = await resolveExistingCheckout({ root: CHECKOUT_ROOT, runCommand });

        expect(commit).toBe('0123abcd');
        expect(specs.map((spec) => spec.args.join(' '))).toEqual(['rev-parse HEAD']);
    });

    test('should refuse an existing directory that is not a git checkout', async () => {
        await outputFile(path.resolve(CHECKOUT_ROOT, 'package.json'), '{}');
        const runCommand = jest.fn<ReturnType<RunCommand>, Parameters<RunCommand>>();

        const promise = resolveExistingCheckout({ root: CHECKOUT_ROOT, runCommand });

        await expect(promise).rejects.toThrow('is not a git checkout');
        expect(runCommand).not.toHaveBeenCalled();
    });
});
