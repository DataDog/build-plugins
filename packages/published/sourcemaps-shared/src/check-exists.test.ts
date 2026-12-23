// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { CheckExistsBatchRequest, CheckExistsSendBatch } from './check-exists';
import {
    CHECK_EXISTS_CONCURRENCY,
    CHECK_EXISTS_TOTAL_TIMEOUT_MS,
    formatCheckExistsErrors,
    getCheckExistsRequestBody,
    partitionByCheckResult,
    runCheckExists,
} from './check-exists';

const sendBatch = jest.fn<ReturnType<CheckExistsSendBatch>, Parameters<CheckExistsSendBatch>>();

const deadlineError = new Error('The duplicate check did not complete within 30000ms.');

const getDebugIds = (count: number) =>
    Array.from({ length: count }, (_, index) => `debug-id-${index}`);

const getRequestedDebugIds = ({ body }: CheckExistsBatchRequest) => body.data.attributes.debug_ids;

// Answers every requested debug ID, marking those in `existing` as present.
const answerWith = (existing: string[]) => async (request: CheckExistsBatchRequest) => {
    const existingSet = new Set(existing);
    const requested = getRequestedDebugIds(request);
    const resultEntries = requested.map((debugId) => [debugId, existingSet.has(debugId)]);
    const results = Object.fromEntries(resultEntries);
    return { data: { attributes: { results } } };
};

describe('getCheckExistsRequestBody', () => {
    test('Should build a JSON:API body', () => {
        const body = getCheckExistsRequestBody(['debug-id-1']);

        expect(body).toEqual({
            data: { type: 'check_exists', attributes: { debug_ids: ['debug-id-1'] } },
        });
    });
});

describe('runCheckExists', () => {
    beforeEach(() => {
        sendBatch.mockReset();
    });

    test('Should only count an explicit true for the requested debug IDs', async () => {
        sendBatch.mockResolvedValue({
            data: {
                attributes: {
                    results: {
                        'debug-id-1': true,
                        'debug-id-2': 'true',
                        'debug-id-3': false,
                        'not-requested': true,
                    },
                },
            },
        });

        const { existingDebugIds, failures } = await runCheckExists(
            ['debug-id-1', 'debug-id-2', 'debug-id-3'],
            sendBatch,
        );

        expect([...existingDebugIds]).toEqual(['debug-id-1']);
        expect(failures).toEqual([]);
    });

    test('Should deduplicate the debug IDs and chunk them across several requests', async () => {
        sendBatch.mockImplementation(answerWith([]));
        const debugIds = getDebugIds(1001);

        await runCheckExists([...debugIds, ...debugIds], sendBatch);

        const bodies = sendBatch.mock.calls.map(([request]) => request.body);
        const firstBody = getCheckExistsRequestBody(debugIds.slice(0, 1000));
        const secondBody = getCheckExistsRequestBody(debugIds.slice(1000));
        expect(bodies).toEqual([firstBody, secondBody]);
    });

    test('Should not request anything without debug IDs', async () => {
        const { existingDebugIds, failures } = await runCheckExists([], sendBatch);

        expect([...existingDebugIds]).toEqual([]);
        expect(failures).toEqual([]);
        expect(sendBatch).not.toHaveBeenCalled();
    });

    test('Should merge the existing debug IDs of every batch', async () => {
        const debugIds = getDebugIds(2500);
        const existing = [debugIds[0], debugIds[1200], debugIds[2499]];
        sendBatch.mockImplementation(answerWith(existing));

        const { existingDebugIds, failures } = await runCheckExists(debugIds, sendBatch);

        expect(sendBatch).toHaveBeenCalledTimes(3);
        expect(existingDebugIds).toEqual(new Set(existing));
        expect(failures).toEqual([]);
    });

    const failureCases: { description: string; send: CheckExistsSendBatch; error: string }[] = [
        {
            description: 'a response without results',
            send: async () => ({}),
            error: 'Invalid check_exists response: missing results.',
        },
        {
            description: 'a failed request',
            send: async () => {
                throw new Error('Request timed out after 5000ms.');
            },
            error: 'Request timed out after 5000ms.',
        },
        {
            description: 'a transport that throws synchronously',
            send: () => {
                throw new Error('Invalid URL');
            },
            error: 'Invalid URL',
        },
    ];

    test.each(failureCases)(
        'Should only fail the batch that got $description',
        async ({ send, error }) => {
            const debugIds = getDebugIds(3000);
            const failedBatch = debugIds.slice(1000, 2000);
            const answer = answerWith(debugIds);
            sendBatch.mockImplementation((request) => {
                const [firstDebugId] = getRequestedDebugIds(request);
                return firstDebugId === failedBatch[0] ? send(request) : answer(request);
            });

            const { existingDebugIds, failures } = await runCheckExists(debugIds, sendBatch);

            expect(existingDebugIds.size).toBe(2000);
            expect(existingDebugIds.has(debugIds[1000])).toBe(false);
            expect(failures).toEqual([{ debugIds: failedBatch, error: new Error(error) }]);
        },
    );

    test('Should check several batches at once, up to the concurrency limit', async () => {
        const batchCount = CHECK_EXISTS_CONCURRENCY + 2;
        const debugIds = getDebugIds(batchCount * 1000);
        let inFlight = 0;
        let maxInFlight = 0;
        sendBatch.mockImplementation(async (request) => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            // Hold the answer until the next turn of the event loop, so every free slot fills.
            await new Promise(setImmediate);
            inFlight -= 1;
            return answerWith([])(request);
        });

        const { failures } = await runCheckExists(debugIds, sendBatch);

        expect(maxInFlight).toBe(CHECK_EXISTS_CONCURRENCY);
        expect(sendBatch).toHaveBeenCalledTimes(batchCount);
        expect(failures).toEqual([]);
    });

    describe('deadline', () => {
        let deadline: AbortController;
        let timeoutSpy: jest.SpyInstance;

        beforeEach(() => {
            deadline = new AbortController();
            timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
        });

        afterEach(() => {
            timeoutSpy.mockRestore();
        });

        test('Should pass the same deadline signal to every batch', async () => {
            sendBatch.mockImplementation(answerWith([]));
            const debugIds = getDebugIds(3000);

            await runCheckExists(debugIds, sendBatch);

            expect(timeoutSpy).toHaveBeenCalledTimes(1);
            expect(timeoutSpy).toHaveBeenCalledWith(CHECK_EXISTS_TOTAL_TIMEOUT_MS);
            const signals = sendBatch.mock.calls.map(([request]) => request.signal);
            expect(signals).toEqual([deadline.signal, deadline.signal, deadline.signal]);
        });

        test('Should give up on the remaining batches once the deadline passes', async () => {
            const debugIds = getDebugIds((CHECK_EXISTS_CONCURRENCY + 2) * 1000);
            sendBatch.mockImplementation(async () => {
                deadline.abort();
                throw new Error('This operation was aborted');
            });

            const { existingDebugIds, failures } = await runCheckExists(debugIds, sendBatch);

            // Only the first batch was sent: the others started after the deadline.
            expect(sendBatch).toHaveBeenCalledTimes(1);
            expect(existingDebugIds.size).toBe(0);
            const uncheckedDebugIds = failures.flatMap((failure) => failure.debugIds);
            expect(new Set(uncheckedDebugIds)).toEqual(new Set(debugIds));
            const errors = failures.map((failure) => failure.error);
            expect(new Set(errors)).toEqual(new Set([deadlineError]));
        });

        test('Should return at the deadline even if the transport ignores it', async () => {
            const debugIds = getDebugIds(2000);
            const pending: { resolve: (value: unknown) => void; reject: (error: Error) => void }[] =
                [];
            sendBatch.mockImplementation(
                () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
            );

            const resultPromise = runCheckExists(debugIds, sendBatch);
            deadline.abort();
            const result = await resultPromise;
            const expectedFailures = [
                { debugIds: debugIds.slice(0, 1000), error: deadlineError },
                { debugIds: debugIds.slice(1000), error: deadlineError },
            ];
            expect(result).toEqual({ existingDebugIds: new Set(), failures: expectedFailures });

            // Late settlements change nothing, and Jest fails the test on an unhandled rejection.
            const lateResponse = await answerWith(debugIds)(sendBatch.mock.calls[0][0]);
            pending[0].resolve(lateResponse);
            pending[1].reject(new Error('This operation was aborted'));
            await new Promise(setImmediate);
            expect(result).toEqual({ existingDebugIds: new Set(), failures: expectedFailures });
        });
    });
});

describe('partitionByCheckResult', () => {
    test('Should count every sourcemap that shares a debug ID', () => {
        const sourcemaps = [
            { file: 'a.js', debugId: 'existing' },
            { file: 'b.js', debugId: 'unchecked' },
            { file: 'c.js', debugId: 'unchecked' },
            { file: 'd.js', debugId: 'missing' },
        ];
        const result = {
            existingDebugIds: new Set(['existing']),
            failures: [{ debugIds: ['unchecked'], error: new Error('HTTP 503') }],
        };

        const partition = partitionByCheckResult(sourcemaps, ({ debugId }) => debugId, result);

        expect(partition).toEqual({
            existing: [sourcemaps[0]],
            toUpload: [sourcemaps[1], sourcemaps[2], sourcemaps[3]],
            unchecked: [sourcemaps[1], sourcemaps[2]],
        });
    });
});

describe('formatCheckExistsErrors', () => {
    test('Should keep each distinct message once, in order', () => {
        const failures = ['HTTP 503', 'Request timed out after 5000ms.', 'HTTP 503'].map(
            (message) => ({ debugIds: [], error: new Error(message) }),
        );

        const errors = formatCheckExistsErrors(failures);

        expect(errors).toBe('HTTP 503 | Request timed out after 5000ms.');
    });
});
