// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { doRequest } from '@dd/core/helpers/request';

import {
    CHECK_EXISTS_CONCURRENCY,
    CHECK_EXISTS_MAX_RETRY_DELAY_MS,
    CHECK_EXISTS_TOTAL_TIMEOUT_MS,
    getCheckExistsUrl,
    getExistingDebugIds,
} from './check-exists';

jest.mock('@dd/core/helpers/request', () => {
    const original = jest.requireActual('@dd/core/helpers/request');
    return {
        ...original,
        doRequest: jest.fn(),
    };
});

const doRequestMock = jest.mocked(doRequest);

const contextMock = {
    apiKey: 'api-key',
    bundlerName: 'webpack',
    site: 'datadoghq.com',
    version: '1.0.0',
};

const getExpectedBody = (debugIds: string[]) =>
    JSON.stringify({ data: { type: 'check_exists', attributes: { debug_ids: debugIds } } });

const getDebugIds = (count: number) =>
    Array.from({ length: count }, (_, index) => `debug-id-${index}`);

type RequestOpts = Parameters<typeof doRequest>[0];

const getBody = async (opts: RequestOpts): Promise<string> => {
    const requestData = await opts.getData!();
    const { data } = requestData;
    if (typeof data !== 'string') {
        throw new Error('Expected a JSON request body.');
    }

    return data;
};

const getRequestBody = (callIndex: number) => getBody(doRequestMock.mock.calls[callIndex][0]);

const getBodyDebugIds = async (opts: RequestOpts): Promise<string[]> => {
    const body = await getBody(opts);
    return JSON.parse(body).data.attributes.debug_ids;
};

// Answers every requested debug ID, marking those in `existing` as present.
const answerWith = (existing: string[]) => async (opts: RequestOpts) => {
    const existingSet = new Set(existing);
    const requested = await getBodyDebugIds(opts);
    const resultEntries = requested.map((debugId) => [debugId, existingSet.has(debugId)]);
    const results = Object.fromEntries(resultEntries);
    return { data: { attributes: { results } } };
};

describe('Error Tracking Plugin check-exists', () => {
    beforeEach(() => {
        doRequestMock.mockReset();
    });

    describe('getCheckExistsUrl', () => {
        test('Should point at the API of the given site', () => {
            expect(getCheckExistsUrl('us3.datadoghq.com')).toBe(
                'https://api.us3.datadoghq.com/api/unstable/sourcemaps/check_exists',
            );
        });
    });

    describe('getExistingDebugIds', () => {
        test('Should only report the debug IDs that already exist', async () => {
            doRequestMock.mockResolvedValue({
                data: { attributes: { results: { 'debug-id-1': true, 'debug-id-2': false } } },
            });

            const { existingDebugIds, failures } = await getExistingDebugIds(
                ['debug-id-1', 'debug-id-2'],
                contextMock,
            );

            expect([...existingDebugIds]).toEqual(['debug-id-1']);
            expect(failures).toEqual([]);
        });

        test('Should only count an explicit true as existing', async () => {
            doRequestMock.mockResolvedValue({
                data: { attributes: { results: { 'debug-id-1': 'false', 'debug-id-2': true } } },
            });

            const { existingDebugIds } = await getExistingDebugIds(
                ['debug-id-1', 'debug-id-2'],
                contextMock,
            );

            expect([...existingDebugIds]).toEqual(['debug-id-2']);
        });

        test('Should post a JSON:API body with the sourcemap origin headers', async () => {
            doRequestMock.mockResolvedValue({ data: { attributes: { results: {} } } });
            const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');

            await getExistingDebugIds(['debug-id-1'], contextMock);

            expect(doRequestMock).toHaveBeenCalledTimes(1);
            const opts = doRequestMock.mock.calls[0][0];
            expect(opts.url).toBe('https://api.datadoghq.com/api/unstable/sourcemaps/check_exists');
            expect(opts.method).toBe('POST');
            expect(opts.type).toBe('json');
            expect(opts.auth).toEqual({ apiKey: 'api-key' });
            expect(await getRequestBody(0)).toBe(getExpectedBody(['debug-id-1']));

            const { headers } = await opts.getData!();
            expect(headers).toEqual(
                expect.objectContaining({
                    'Content-Type': 'application/vnd.api+json',
                    'DD-EVP-ORIGIN': 'webpack-build-plugin_sourcemaps',
                    'DD-EVP-ORIGIN-VERSION': '1.0.0',
                }),
            );

            timeoutSpy.mockRestore();
        });

        test('Should deduplicate the debug IDs', async () => {
            doRequestMock.mockResolvedValue({ data: { attributes: { results: {} } } });

            await getExistingDebugIds(['debug-id-1', 'debug-id-1'], contextMock);

            expect(doRequestMock).toHaveBeenCalledTimes(1);
            expect(await getRequestBody(0)).toBe(getExpectedBody(['debug-id-1']));
        });

        test('Should not request anything without debug IDs', async () => {
            const { existingDebugIds, failures } = await getExistingDebugIds([], contextMock);

            expect([...existingDebugIds]).toEqual([]);
            expect(failures).toEqual([]);
            expect(doRequestMock).not.toHaveBeenCalled();
        });

        test('Should chunk the debug IDs across several requests', async () => {
            doRequestMock.mockResolvedValue({ data: { attributes: { results: {} } } });
            const debugIds = getDebugIds(1001);

            await getExistingDebugIds(debugIds, contextMock);

            expect(doRequestMock).toHaveBeenCalledTimes(2);
            expect(await getRequestBody(0)).toBe(getExpectedBody(debugIds.slice(0, 1000)));
            expect(await getRequestBody(1)).toBe(getExpectedBody(debugIds.slice(1000)));
        });

        test('Should merge the existing debug IDs of every batch', async () => {
            const debugIds = getDebugIds(2500);
            const existing = [debugIds[0], debugIds[1200], debugIds[2499]];
            doRequestMock.mockImplementation(answerWith(existing));

            const { existingDebugIds, failures } = await getExistingDebugIds(debugIds, contextMock);

            expect(doRequestMock).toHaveBeenCalledTimes(3);
            expect([...existingDebugIds].sort()).toEqual([...existing].sort());
            expect(failures).toEqual([]);
        });

        const failureCases = [
            {
                description: 'report a failed request as a failed batch',
                setup: () => {
                    doRequestMock.mockRejectedValue(new Error('HTTP 500 Internal Server Error'));
                },
                expectedError: 'HTTP 500 Internal Server Error',
            },
            {
                description: 'report a response without results as a failed batch',
                setup: () => {
                    doRequestMock.mockResolvedValue({});
                },
                expectedError: 'Invalid check_exists response: missing results.',
            },
        ];

        test.each(failureCases)('Should $description', async ({ setup, expectedError }) => {
            setup();

            const { existingDebugIds, failures } = await getExistingDebugIds(
                ['debug-id-1'],
                contextMock,
            );

            expect([...existingDebugIds]).toEqual([]);
            expect(failures).toEqual([
                { debugIds: ['debug-id-1'], error: new Error(expectedError) },
            ]);
        });

        test('Should only report the batch that failed and keep the results of the others', async () => {
            const debugIds = getDebugIds(3000);
            const answer = answerWith(debugIds);
            doRequestMock.mockImplementation(async (opts) => {
                const requested = await getBodyDebugIds(opts);
                if (requested[0] === debugIds[1000]) {
                    throw new Error('Request timed out after 5000ms.');
                }
                return answer(opts);
            });

            const { existingDebugIds, failures } = await getExistingDebugIds(debugIds, contextMock);

            expect(doRequestMock).toHaveBeenCalledTimes(3);
            expect(existingDebugIds.size).toBe(2000);
            expect(existingDebugIds.has(debugIds[0])).toBe(true);
            expect(existingDebugIds.has(debugIds[1000])).toBe(false);
            expect(existingDebugIds.has(debugIds[2000])).toBe(true);
            expect(failures).toEqual([
                {
                    debugIds: debugIds.slice(1000, 2000),
                    error: new Error('Request timed out after 5000ms.'),
                },
            ]);
        });

        test('Should check several batches at once, up to the concurrency limit', async () => {
            const batchCount = CHECK_EXISTS_CONCURRENCY + 2;
            const debugIds = getDebugIds(batchCount * 1000);
            const requestedDebugIds: string[] = [];
            let inFlight = 0;
            let maxInFlight = 0;
            doRequestMock.mockImplementation(async (opts) => {
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                const requested = await getBodyDebugIds(opts);
                requestedDebugIds.push(...requested);
                // Hold the answer until the next turn of the event loop, so every free slot fills.
                await new Promise(setImmediate);
                inFlight -= 1;
                return answerWith([])(opts);
            });

            const { failures } = await getExistingDebugIds(debugIds, contextMock);

            expect(maxInFlight).toBe(CHECK_EXISTS_CONCURRENCY);
            expect(doRequestMock).toHaveBeenCalledTimes(batchCount);
            expect(requestedDebugIds.sort()).toEqual([...debugIds].sort());
            expect(failures).toEqual([]);
        });

        test('Should count the retries across batches', async () => {
            doRequestMock.mockImplementation(async (opts) => {
                const retryError = new Error('Request timed out after 5000ms.');
                opts.onRetry?.(retryError, 1);
                opts.onRetry?.(retryError, 2);
                return answerWith([])(opts);
            });

            const { retries } = await getExistingDebugIds(getDebugIds(1500), contextMock);

            expect(retries).toBe(4);
        });

        test('Should give up on the remaining batches once the overall deadline passes', async () => {
            const deadline = new AbortController();
            const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
            const debugIds = getDebugIds((CHECK_EXISTS_CONCURRENCY + 2) * 1000);
            doRequestMock.mockImplementation(async () => {
                deadline.abort();
                throw new Error('This operation was aborted');
            });

            const { existingDebugIds, failures } = await getExistingDebugIds(debugIds, contextMock);

            // Only the first batch was sent: the others started after the deadline.
            expect(doRequestMock).toHaveBeenCalledTimes(1);
            expect(existingDebugIds.size).toBe(0);
            expect(failures).toHaveLength(CHECK_EXISTS_CONCURRENCY + 2);
            const uncheckedDebugIds = failures.flatMap((failure) => failure.debugIds);
            expect(uncheckedDebugIds.sort()).toEqual([...debugIds].sort());
            for (const { error } of failures) {
                expect(error.message).toBe(
                    `The duplicate check did not complete within ${CHECK_EXISTS_TOTAL_TIMEOUT_MS}ms.`,
                );
            }

            timeoutSpy.mockRestore();
        });

        test('Should stop a retry backoff at the overall deadline and keep finished batches', async () => {
            jest.useFakeTimers();
            const { doRequest: realDoRequest } = jest.requireActual('@dd/core/helpers/request');
            doRequestMock.mockImplementation(realDoRequest);
            const deadline = new AbortController();
            const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
            const timeoutSpy = jest
                .spyOn(AbortSignal, 'timeout')
                .mockImplementation((ms) =>
                    ms === CHECK_EXISTS_TOTAL_TIMEOUT_MS ? deadline.signal : originalTimeout(ms),
                );
            const debugIds = getDebugIds(2000);
            const failedDebugIds = debugIds.slice(1000);
            const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
                const requested: string[] = JSON.parse(String(init?.body)).data.attributes
                    .debug_ids;
                if (requested[0] === failedDebugIds[0]) {
                    throw new TypeError('fetch failed');
                }
                const results = Object.fromEntries(requested.map((debugId) => [debugId, true]));
                return new Response(JSON.stringify({ data: { attributes: { results } } }));
            });

            try {
                const resultPromise = getExistingDebugIds(debugIds, contextMock);
                // Both batches have been sent once, and the failed one waits on its backoff:
                // timers don't run until they are advanced.
                await jest.advanceTimersByTimeAsync(0);
                expect(fetchSpy).toHaveBeenCalledTimes(2);

                deadline.abort();
                const { existingDebugIds, failures, retries } = await resultPromise;

                expect(existingDebugIds).toEqual(new Set(debugIds.slice(0, 1000)));
                expect(failures).toEqual([
                    {
                        debugIds: failedDebugIds,
                        error: new Error(
                            `The duplicate check did not complete within ${CHECK_EXISTS_TOTAL_TIMEOUT_MS}ms.`,
                        ),
                    },
                ]);
                expect(retries).toBe(1);

                // The interrupted retry never sends its request.
                await jest.advanceTimersByTimeAsync(CHECK_EXISTS_MAX_RETRY_DELAY_MS);
                expect(fetchSpy).toHaveBeenCalledTimes(2);
            } finally {
                fetchSpy.mockRestore();
                timeoutSpy.mockRestore();
                jest.useRealTimers();
            }
        });
    });
});
