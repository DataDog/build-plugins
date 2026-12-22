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
// How deep the first fetch after the tip goes when the tip is too new. Chatwoot,
// the busiest public target, had 56 commits on its branch's first-parent history
// in the 3 days before 2026-12-17, so one fetch usually reaches the commit.
const FIRST_HISTORY_DEPTH = 64;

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
// fetches the tip again, deeper each time, until its first-parent history reaches
// a commit made before committedBefore. Works with a branch name or a full commit SHA.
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
    const fetchCommits = (
        fetchRef: string,
        depth: number,
        label: string,
    ): Promise<CommandResult> => {
        const fetchArgs = ['fetch', '--depth', String(depth), '--no-tags', 'origin', fetchRef];
        return withRetries(() => runGit(fetchArgs, label, authEnvironment), networkRetryDelaysMs);
    };

    const findFirstParentBefore = async (
        tip: string,
        since: string,
    ): Promise<string | undefined> => {
        const found = await runGit(
            [
                'log',
                '--first-parent',
                '-1',
                `--before=${since}`,
                '--no-show-signature',
                '--format=%H',
                tip,
            ],
            `find the newest commit of ${repository.name} ${ref} before ${since}`,
        );
        // The output also has git's stderr, such as warnings.
        const lines = found.output.split('\n');
        return lines.find((line) => COMMIT_PATTERN.test(line));
    };

    const isShallow = async (): Promise<boolean> => {
        const result = await runGit(
            ['rev-parse', '--is-shallow-repository'],
            `check whether ${repository.name} ${ref} has more history`,
        );
        return result.output.trim() === 'true';
    };

    // Finds the newest commit on the fetched tip's first-parent history made before
    // cutoff. It fetches the tip by its SHA, so the branch moving in the meantime
    // doesn't matter. An absolute depth counts commits along every path from the
    // tip, so a merge whose other parent is old doesn't cut its first parent off.
    const findCommitBefore = async (cutoff: Date): Promise<string> => {
        const since = cutoff.toISOString();
        const fetched = await runGit(
            ['rev-parse', 'FETCH_HEAD'],
            `resolve ${repository.name} ${ref}`,
        );
        const tip = fetched.output.trim();
        let commit = await findFirstParentBefore(tip, since);
        let depth = FIRST_HISTORY_DEPTH;
        while (!commit && (await isShallow())) {
            await fetchCommits(tip, depth, `fetch ${depth} commits of ${repository.name} ${ref}`);
            depth *= 2;
            commit = await findFirstParentBefore(tip, since);
        }
        if (!commit) {
            throw new CanaryCommandError(
                `${repository.name} ${ref} has no commit from before ${since}.`,
            );
        }
        return commit;
    };

    await runGit(['init', '--quiet'], 'initialize target checkout');
    await runGit(['remote', 'add', 'origin', remoteUrl], 'add target remote');
    await fetchCommits(ref, 1, `fetch ${repository.name} ${ref}`);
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
