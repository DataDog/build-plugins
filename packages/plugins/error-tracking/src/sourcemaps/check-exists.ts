// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { getCheckExistsBatches } from '@datadog/sourcemaps-shared';
import { doRequest, getOriginHeaders } from '@dd/core/helpers/request';

// The endpoint itself answers in ~25ms (p99 ~250ms), but on the client a request can also wait
// on connection setup or on an event loop kept busy by the rest of the build. Give it a few
// seconds before retrying: a batch that still fails sends up to 1,000 sourcemaps to the upload.
export const CHECK_EXISTS_TIMEOUT_MS = 5_000;
export const CHECK_EXISTS_RETRIES = 2;
// Randomized exponential backoff between attempts: 0.5-1s, then 1-2s.
export const CHECK_EXISTS_MIN_RETRY_DELAY_MS = 500;
export const CHECK_EXISTS_MAX_RETRY_DELAY_MS = 2_000;
// Batches in flight at once.
export const CHECK_EXISTS_CONCURRENCY = 4;
// Bounds the whole check, retries included, so an unresponsive endpoint can't hold the build:
// once it's spent, the batches still unchecked are uploaded.
export const CHECK_EXISTS_TOTAL_TIMEOUT_MS = 30_000;

export const CHECK_EXISTS_API_PATH = 'api/unstable/sourcemaps/check_exists';

export const getCheckExistsUrl = (site: string) => `https://api.${site}/${CHECK_EXISTS_API_PATH}`;

type CheckExistsResponse = {
    data?: {
        attributes?: {
            // Untrusted wire values: only an explicit `true` counts as existing.
            results?: Record<string, unknown>;
        };
    };
};

export type CheckExistsContext = {
    apiKey: string;
    bundlerName: string;
    site: string;
    version: string;
};

export type CheckExistsFailure = {
    debugIds: string[];
    error: Error;
};

export type CheckExistsResult = {
    // Debug IDs Datadog already holds a sourcemap for.
    existingDebugIds: Set<string>;
    // Batches that could not be checked, even after retries. Their sourcemaps must be uploaded.
    failures: CheckExistsFailure[];
    retries: number;
};

const toError = (error: unknown): Error =>
    error instanceof Error ? error : new Error(String(error));

// Runs `task` over every item, with at most `concurrency` of them in flight.
const runWithConcurrency = async <T>(
    items: T[],
    concurrency: number,
    task: (item: T) => Promise<void>,
): Promise<void> => {
    let nextIndex = 0;
    const runNext = async (): Promise<void> => {
        while (nextIndex < items.length) {
            const item = items[nextIndex];
            nextIndex += 1;
            // eslint-disable-next-line no-await-in-loop
            await task(item);
        }
    };
    const workerCount = Math.min(concurrency, items.length);
    const workers = Array.from({ length: workerCount }, runNext);
    await Promise.all(workers);
};

// Asks Datadog which of the debug IDs it already holds a sourcemap for.
// Never throws for a failed batch: it is reported in `failures` instead, so the caller can
// upload only that batch's sourcemaps rather than all of them.
export const getExistingDebugIds = async (
    debugIds: string[],
    context: CheckExistsContext,
): Promise<CheckExistsResult> => {
    const result: CheckExistsResult = { existingDebugIds: new Set(), failures: [], retries: 0 };
    const batches = [...getCheckExistsBatches(debugIds)];
    if (batches.length === 0) {
        return result;
    }

    const originHeaders = getOriginHeaders({
        bundler: context.bundlerName,
        plugin: 'sourcemaps',
        version: context.version,
    });
    const url = getCheckExistsUrl(context.site);
    // One deadline for the whole check, while `timeout` bounds each attempt.
    const deadlineSignal = AbortSignal.timeout(CHECK_EXISTS_TOTAL_TIMEOUT_MS);
    const deadlineError = new Error(
        `The duplicate check did not complete within ${CHECK_EXISTS_TOTAL_TIMEOUT_MS}ms.`,
    );

    const checkBatch = async (batch: string[]) => {
        if (deadlineSignal.aborted) {
            result.failures.push({ debugIds: batch, error: deadlineError });
            return;
        }

        const body = JSON.stringify({
            data: { type: 'check_exists', attributes: { debug_ids: batch } },
        });
        // The endpoint speaks JSON:API on the wire.
        const requestData = {
            data: body,
            headers: {
                'Content-Type': 'application/vnd.api+json',
                ...originHeaders,
            },
        };

        try {
            const response = await doRequest<CheckExistsResponse>({
                auth: { apiKey: context.apiKey },
                method: 'POST',
                retries: CHECK_EXISTS_RETRIES,
                minTimeout: CHECK_EXISTS_MIN_RETRY_DELAY_MS,
                maxTimeout: CHECK_EXISTS_MAX_RETRY_DELAY_MS,
                // The request only reads, so replaying it after a network error is safe.
                retryFetchErrors: true,
                timeout: CHECK_EXISTS_TIMEOUT_MS,
                signal: deadlineSignal,
                type: 'json',
                url,
                getData: () => requestData,
                onRetry: () => {
                    result.retries += 1;
                },
            });

            const results = response?.data?.attributes?.results;
            if (results === undefined) {
                throw new Error('Invalid check_exists response: missing results.');
            }

            for (const [debugId, exists] of Object.entries(results)) {
                if (exists === true) {
                    result.existingDebugIds.add(debugId);
                }
            }
        } catch (error: unknown) {
            const batchError = deadlineSignal.aborted ? deadlineError : toError(error);
            result.failures.push({ debugIds: batch, error: batchError });
        }
    };

    await runWithConcurrency(batches, CHECK_EXISTS_CONCURRENCY, checkBatch);

    return result;
};
