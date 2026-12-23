// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { getCheckExistsBatches } from './batches';

export const CHECK_EXISTS_API_PATH = '/api/unstable/sourcemaps/check_exists';
export const CHECK_EXISTS_CONTENT_TYPE = 'application/vnd.api+json';
// What each transport applies to a single batch. Field meanings line up with async-retry:
// retries, minTimeout, maxTimeout (factor 2, randomize true).
export const CHECK_EXISTS_RETRY_POLICY = {
    attemptTimeoutMs: 5_000,
    retries: 2,
    minRetryDelayMs: 500,
    maxRetryDelayMs: 2_000,
} as const;
export const CHECK_EXISTS_CONCURRENCY = 4;
// Bounds the whole check, retries included, so an unresponsive endpoint can't hold the build.
export const CHECK_EXISTS_TOTAL_TIMEOUT_MS = 30_000;

export type CheckExistsRequestBody = {
    data: { type: 'check_exists'; attributes: { debug_ids: string[] } };
};
export type CheckExistsBatchRequest = { body: CheckExistsRequestBody; signal: AbortSignal };
// Sends one batch and resolves to the parsed JSON response body. The transport owns HTTP,
// auth and origin headers, and retries per CHECK_EXISTS_RETRY_POLICY. It must abort the
// in-flight request when `signal` aborts and must not start new attempts after that.
export type CheckExistsSendBatch = (request: CheckExistsBatchRequest) => Promise<unknown>;
export type CheckExistsFailure = { debugIds: string[]; error: Error };
export type CheckExistsResult = {
    existingDebugIds: Set<string>;
    failures: CheckExistsFailure[];
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

const getResults = (response: unknown) => {
    const data = isRecord(response) ? response.data : undefined;
    const attributes = isRecord(data) ? data.attributes : undefined;
    const results = isRecord(attributes) ? attributes.results : undefined;
    return isRecord(results) ? results : undefined;
};

const toError = (error: unknown) => {
    const message = String(error);
    return error instanceof Error ? error : new Error(message);
};

export const getCheckExistsRequestBody = (debugIds: string[]): CheckExistsRequestBody => ({
    data: { type: 'check_exists', attributes: { debug_ids: debugIds } },
});

// Asks Datadog, through `sendBatch`, which debug IDs it already holds a sourcemap for.
// Never rejects: a batch that can't be checked lands in `failures`, so the caller can upload
// only its sourcemaps. Returns by the deadline, even if the transport ignores the signal.
export const runCheckExists = async (
    debugIds: readonly string[],
    sendBatch: CheckExistsSendBatch,
): Promise<CheckExistsResult> => {
    const result: CheckExistsResult = { existingDebugIds: new Set(), failures: [] };
    const batches = [...getCheckExistsBatches(debugIds)];
    if (batches.length === 0) {
        return result;
    }

    const signal = AbortSignal.timeout(CHECK_EXISTS_TOTAL_TIMEOUT_MS);
    const deadlineError = new Error(
        `The duplicate check did not complete within ${CHECK_EXISTS_TOTAL_TIMEOUT_MS}ms.`,
    );
    let onDeadline = () => {};
    const deadline = new Promise<never>((_, reject) => {
        onDeadline = () => reject(deadlineError);
    });
    // Only raced against in-flight batches: its rejection is never an error on its own.
    deadline.catch(() => {});
    signal.addEventListener('abort', onDeadline, { once: true });

    const checkBatch = async (batch: string[]) => {
        try {
            if (signal.aborted) {
                throw deadlineError;
            }
            const body = getCheckExistsRequestBody(batch);
            const sent = sendBatch({ body, signal });
            // Racing the batch also handles a rejection that lands after the deadline,
            // and drops a late answer.
            const response = await Promise.race([sent, deadline]);
            const results = getResults(response);
            if (results === undefined) {
                throw new Error('Invalid check_exists response: missing results.');
            }
            // Untrusted wire values: only an explicit `true` for this batch's IDs counts.
            for (const debugId of batch) {
                if (results[debugId] === true) {
                    result.existingDebugIds.add(debugId);
                }
            }
        } catch (error: unknown) {
            const batchError = signal.aborted ? deadlineError : toError(error);
            result.failures.push({ debugIds: batch, error: batchError });
        }
    };

    // A small pool, to keep the package free of dependencies.
    let nextBatch = 0;
    const runWorker = async () => {
        while (nextBatch < batches.length) {
            const batch = batches[nextBatch];
            nextBatch += 1;
            // eslint-disable-next-line no-await-in-loop
            await checkBatch(batch);
        }
    };
    const workerCount = Math.min(CHECK_EXISTS_CONCURRENCY, batches.length);
    const workers = Array.from({ length: workerCount }, runWorker);
    await Promise.all(workers);
    signal.removeEventListener('abort', onDeadline);

    return result;
};

// `unchecked` is the part of `toUpload` whose batch failed. Counts items rather than debug IDs,
// as several sourcemaps can share one.
export const partitionByCheckResult = <T>(
    items: readonly T[],
    getDebugId: (item: T) => string,
    result: CheckExistsResult,
): { existing: T[]; toUpload: T[]; unchecked: T[] } => {
    const failedDebugIds = result.failures.flatMap((failure) => failure.debugIds);
    const uncheckedDebugIds = new Set(failedDebugIds);
    const existing: T[] = [];
    const toUpload: T[] = [];
    const unchecked: T[] = [];
    for (const item of items) {
        const debugId = getDebugId(item);
        if (result.existingDebugIds.has(debugId)) {
            existing.push(item);
            continue;
        }
        toUpload.push(item);
        if (uncheckedDebugIds.has(debugId)) {
            unchecked.push(item);
        }
    }
    return { existing, toUpload, unchecked };
};

export const formatCheckExistsErrors = (failures: readonly CheckExistsFailure[]): string => {
    const messages = failures.map(({ error }) => error.message);
    const uniqueMessages = new Set(messages);
    return [...uniqueMessages].join(' | ');
};
