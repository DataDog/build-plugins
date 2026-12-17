// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { existsSync, mkdir } from '@dd/core/helpers/fs';
import { glob } from 'glob';
import path from 'path';

import { REGISTRY_HOLD_MS } from './registry-hold';
import { CanaryCommandError, runCheckedCommand, withRetries } from './runner';
import type { CommandResult, RunCommand, TargetRepository } from './types';

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const COMMIT_TIME_PATTERN = /^\d+$/;

export type CheckoutRef = {
    // Branch or full commit SHA to fetch.
    ref: string;
    // When set, the canary checks out the newest commit on ref's first-parent
    // history made before this time, instead of ref itself.
    committedBefore: Date | undefined;
};

// A manual override wins over a temporary pin, which wins over the tracked branch.
// The canary checks out an override or a pin as is. From the tracked branch, it
// takes the newest commit that is at least REGISTRY_HOLD_MS old: a commit can only
// pin package versions that npm had published when it was made, so Datadog's npm
// mirror, which holds new versions back, serves every version that commit pins.
export const getCheckoutRef = (
    repository: TargetRepository,
    override: string | undefined,
    now: Date,
): CheckoutRef => {
    if (override !== undefined) {
        return { ref: override, committedBefore: undefined };
    }
    if (repository.pin) {
        return { ref: repository.pin.commit, committedBefore: undefined };
    }
    const cutoffMs = now.getTime() - REGISTRY_HOLD_MS;
    return { ref: repository.branch, committedBefore: new Date(cutoffMs) };
};

// Passes the token to git through GIT_CONFIG_* variables, so it never appears in a
// command line, a command log, or the checkout's .git/config.
export const getGitAuthEnvironment = (token: string | undefined): Record<string, string> => {
    if (!token) {
        return {};
    }
    const credentials = Buffer.from(`x-access-token:${token}`).toString('base64');
    return {
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
        GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${credentials}`,
    };
};

const assertEmptyDirectory = async (root: string): Promise<void> => {
    if (!existsSync(root)) {
        return;
    }
    const entries = await glob('*', { cwd: root, dot: true });
    if (entries.length > 0) {
        throw new CanaryCommandError(
            `${root} is not empty. canary-checkout only creates fresh checkouts.`,
        );
    }
};

// Fetches as little history as it can, so even very large repositories check out
// quickly: one commit, unless committedBefore is set and the tip is newer. Then it
// also fetches the history since committedBefore, and one more commit on each path,
// which reaches the newest older commit. Works with a branch name or a full commit SHA.
export const checkoutTarget = async ({
    committedBefore,
    networkRetryDelaysMs,
    ref,
    repository,
    root,
    runCommand,
    token,
}: {
    committedBefore: Date | undefined;
    networkRetryDelaysMs: number[];
    ref: string;
    repository: TargetRepository;
    root: string;
    runCommand: RunCommand;
    token: string | undefined;
}): Promise<string> => {
    await assertEmptyDirectory(root);
    await mkdir(root);

    const runGit = (
        args: string[],
        label: string,
        env: Record<string, string> = {},
    ): Promise<CommandResult> => {
        return runCheckedCommand(runCommand, {
            command: 'git',
            args,
            cwd: root,
            env: { GIT_TERMINAL_PROMPT: '0', ...env },
            label,
        });
    };

    const remoteUrl = `https://github.com/${repository.name}.git`;
    const authEnvironment = getGitAuthEnvironment(token);
    const fetchRef = (args: string[], label: string): Promise<CommandResult> => {
        return withRetries(
            () => runGit(['fetch', ...args, '--no-tags', 'origin', ref], label, authEnvironment),
            networkRetryDelaysMs,
        );
    };

    // Finds the newest commit on ref's first-parent history made before cutoff.
    // Git can't fetch the history since a time that's after the tip, so it only
    // does when the tip is newer.
    const findCommitBefore = async (cutoff: Date): Promise<string> => {
        const since = cutoff.toISOString();
        const tipTime = await runGit(
            ['log', '-1', '--format=%ct', 'FETCH_HEAD'],
            `read the time of ${repository.name} ${ref}`,
        );
        const tipSeconds = tipTime.output.trim();
        if (!COMMIT_TIME_PATTERN.test(tipSeconds)) {
            throw new CanaryCommandError(
                `Could not read the commit time of ${repository.name} ${ref}: ${tipSeconds}`,
            );
        }
        if (Number(tipSeconds) * 1_000 > cutoff.getTime()) {
            await fetchRef(
                [`--shallow-since=${since}`],
                `fetch ${repository.name} ${ref} since ${since}`,
            );
            await fetchRef(['--deepen=1'], `fetch ${repository.name} ${ref} before ${since}`);
        }
        const found = await runGit(
            ['log', '--first-parent', '-1', `--before=${since}`, '--format=%H', 'FETCH_HEAD'],
            `find the newest commit of ${repository.name} ${ref} before ${since}`,
        );
        const commit = found.output.trim();
        if (!COMMIT_PATTERN.test(commit)) {
            throw new CanaryCommandError(
                `${repository.name} ${ref} has no commit from before ${since}.`,
            );
        }
        return commit;
    };

    await runGit(['init', '--quiet'], 'initialize target checkout');
    await runGit(['remote', 'add', 'origin', remoteUrl], 'add target remote');
    await fetchRef(['--depth', '1'], `fetch ${repository.name} ${ref}`);
    const commit = committedBefore ? await findCommitBefore(committedBefore) : 'FETCH_HEAD';
    await runGit(['checkout', '--quiet', '--detach', commit], `check out ${ref}`);
    const revision = await runGit(['rev-parse', 'HEAD'], 'resolve target commit');
    return revision.output.trim();
};

// Resolves the commit of a checkout that canary-checkout didn't make, for example
// one a CI job fetched itself so that no build-plugins code ever holds its token.
export const resolveExistingCheckout = async ({
    root,
    runCommand,
}: {
    root: string;
    runCommand: RunCommand;
}): Promise<string> => {
    if (!existsSync(path.resolve(root, '.git'))) {
        throw new CanaryCommandError(`${root} is not a git checkout.`);
    }
    const revision = await runCheckedCommand(runCommand, {
        command: 'git',
        args: ['rev-parse', 'HEAD'],
        cwd: root,
        env: { GIT_TERMINAL_PROMPT: '0' },
        label: 'resolve target commit',
    });
    return revision.output.trim();
};
