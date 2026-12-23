// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    CHECK_EXISTS_RETRY_POLICY,
    CHECK_EXISTS_TOTAL_TIMEOUT_MS,
} from '@datadog/sourcemaps-shared';
import { doRequest } from '@dd/core/helpers/request';

import { getCheckExistsUrl, getExistingDebugIds } from './check-exists';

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
        test('Should post a JSON:API body with the sourcemap origin headers', async () => {
            doRequestMock.mockResolvedValue({ data: { attributes: { results: {} } } });
            const deadline = new AbortController();
            const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);

            await getExistingDebugIds(['debug-id-1'], contextMock);

            expect(doRequestMock).toHaveBeenCalledTimes(1);
            const opts = doRequestMock.mock.calls[0][0];
            expect(opts.url).toBe('https://api.datadoghq.com/api/unstable/sourcemaps/check_exists');
            expect(opts.method).toBe('POST');
            expect(opts.type).toBe('json');
            expect(opts.auth).toEqual({ apiKey: 'api-key' });
            expect(opts).toMatchObject({
                retries: CHECK_EXISTS_RETRY_POLICY.retries,
                minTimeout: CHECK_EXISTS_RETRY_POLICY.minRetryDelayMs,
                maxTimeout: CHECK_EXISTS_RETRY_POLICY.maxRetryDelayMs,
                timeout: CHECK_EXISTS_RETRY_POLICY.attemptTimeoutMs,
                retryFetchErrors: true,
            });
            expect(opts.signal).toBe(deadline.signal);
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
                const { existingDebugIds, failures } = await resultPromise;

                expect(existingDebugIds).toEqual(new Set(debugIds.slice(0, 1000)));
                expect(failures).toEqual([
                    {
                        debugIds: failedDebugIds,
                        error: new Error(
                            `The duplicate check did not complete within ${CHECK_EXISTS_TOTAL_TIMEOUT_MS}ms.`,
                        ),
                    },
                ]);

                // The interrupted retry never sends its request.
                await jest.advanceTimersByTimeAsync(CHECK_EXISTS_RETRY_POLICY.maxRetryDelayMs);
                expect(fetchSpy).toHaveBeenCalledTimes(2);
            } finally {
                fetchSpy.mockRestore();
                timeoutSpy.mockRestore();
                jest.useRealTimers();
            }
        });
    });
});
