// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { getClosest } from '@dd/core/helpers/paths';
import { shouldGetGitInfo } from '@dd/core/helpers/plugins';
import type { GetInternalPlugins, GetPluginsArg } from '@dd/core/types';
import path from 'path';

import { getRepositoryData, newSimpleGit } from './helpers';

export const PLUGIN_NAME = 'datadog-git-plugin';

export const getGitPlugins: GetInternalPlugins = (arg: GetPluginsArg) => {
    const { options, context } = arg;
    const repositoryUrl = options.gitRepositoryUrl?.trim();
    const log = context.getLogger(PLUGIN_NAME);
    const timeGit = log.time('get git information', { start: false });
    const processGit = async (gitDir: string) => {
        try {
            const git = await newSimpleGit(path.dirname(gitDir));
            if (!repositoryUrl && (await git.getRemotes(true)).length === 0) {
                log.warn(
                    'No git remotes available, skipping git plugin. ' +
                        'This is expected for a repository that has not been pushed yet.',
                );
                timeGit.end();
                return;
            }

            const repositoryData = await getRepositoryData(git, repositoryUrl);
            context.git = repositoryData;
            // Let plugins that wait for git data continue without waiting for the hook's handlers.
            context.markGitReady();

            timeGit.end();
            await context.asyncHook('git', context.git);
        } catch (e: any) {
            log.error(`Could not get git information: ${e.message}`);
        } finally {
            context.markGitReady();
        }
    };

    return [
        {
            name: PLUGIN_NAME,
            enforce: 'pre',
            buildRoot(buildRoot) {
                if (context.env === 'test' || !shouldGetGitInfo(options)) {
                    return;
                }

                try {
                    timeGit.resume();
                    // Add git information to the context.
                    const gitDir = getClosest(buildRoot, '.git');
                    if (!gitDir) {
                        log.warn('No .git directory found, skipping git plugin.');
                        timeGit.end();
                        return;
                    }

                    // buildRoot hook is sync because xpack can't make it async.
                    // So we queue the async part of the plugin.
                    context.markGitPending();
                    context.queue(processGit(gitDir));
                } catch (e: any) {
                    // We don't want to have the build fail for this.
                    log.error(`Could not get git information: ${e.message}`);
                }
            },
        },
    ];
};
