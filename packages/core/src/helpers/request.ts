// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import retry from 'async-retry';
import { Duplex } from 'stream';
import type { RequestInit } from 'undici-types';
import zlib from 'zlib';

import type { RequestOpts } from '../types';

const formatErrorEntry = (e: unknown): string => {
    if (e === null || typeof e !== 'object') {
        return '';
    }
    return Object.entries(e)
        .map(
            ([key, value]) =>
                `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`,
        )
        .join(', ');
};

const parseErrorDetails = (bodyText: string): string => {
    try {
        const body: unknown = JSON.parse(bodyText);
        if (body !== null && typeof body === 'object') {
            if ('errors' in body && Array.isArray(body.errors)) {
                const details = body.errors
                    .map(formatErrorEntry)
                    .filter((s) => s.length > 0)
                    .join('\n');
                if (details) {
                    return details;
                }
            } else {
                const entry = formatErrorEntry(body);
                if (entry) {
                    return entry;
                }
            }
        }
    } catch {
        // Body is not JSON.
    }
    return bodyText;
};

export const getOriginHeaders = (opts: { bundler: string; plugin: string; version: string }) => {
    return {
        'DD-EVP-ORIGIN': `${opts.bundler}-build-plugin_${opts.plugin}`,
        'DD-EVP-ORIGIN-VERSION': opts.version,
    };
};

export type RequestData = {
    data: ReadableStream;
    headers: Record<string, string>;
};

// Set once a server answers a zstd request with a 415, so every following request uses gzip.
let isZstdRejected = false;

// Over a 100 Mbps link, uploading sourcemaps with zstd 6 is ~25% faster than with gzip's default
// level, for ~10% smaller payloads.
const getCompression = () => {
    // zstd is only available from Node.js 22.15 and 23.8.
    if (typeof zlib.createZstdCompress === 'function' && !isZstdRejected) {
        const params = { [zlib.constants.ZSTD_c_compressionLevel]: 6 };
        return { encoding: 'zstd', stream: zlib.createZstdCompress({ params }) };
    }
    return { encoding: 'gzip', stream: zlib.createGzip() };
};

export type FormBuilder = () => Promise<FormData> | FormData;

export const createRequestData = async (options: {
    getForm: FormBuilder;
    defaultHeaders: Record<string, string>;
    zip?: boolean;
}): Promise<RequestData> => {
    const { getForm, defaultHeaders = {}, zip = true } = options;
    const form = await getForm();

    // Serialize FormData through Request to get a streaming body
    // and auto-generated headers (boundary) that we can forward while compressing it.
    const req = new Request('fake://url', { method: 'POST', body: form });

    // Consume serialization and optional compression fully before starting fetch, so
    // reading file-backed blobs and compressing them happen outside the HTTP request's
    // body-receive deadline. The buffered payload uses memory for each concurrent upload.
    const compression = zip ? getCompression() : undefined;
    const rawStream = compression
        ? req.body!.pipeThrough(Duplex.toWeb(compression.stream))
        : req.body!;

    const bodyBuffer = new Uint8Array(await new Response(rawStream).arrayBuffer());
    const data = new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bodyBuffer);
            controller.close();
        },
    });

    const headers = {
        'Content-Encoding': compression ? compression.encoding : 'multipart/form-data',
        'Content-Length': String(bodyBuffer.byteLength),
        ...defaultHeaders,
        ...Object.fromEntries(req.headers.entries()),
    };

    return { data, headers };
};

export const ERROR_CODES_NO_RETRY = [400, 401, 403, 404, 405, 409, 413, 415];
export const NB_RETRIES = 5;

export const isRetriableFetchError = (error: unknown, signal?: AbortSignal): boolean => {
    if (signal?.aborted) {
        return false;
    }
    if (error === null || typeof error !== 'object') {
        return false;
    }
    if ('name' in error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        return false;
    }
    // Prefer bounded retries over dropping uploads because a recoverable error code
    // is unknown. Permanent fetch failures may also exhaust the retry budget.
    return true;
};

const getAttemptSignal = (
    signal: AbortSignal | undefined,
    timeoutSignal: AbortSignal | undefined,
): AbortSignal | undefined => {
    if (signal && timeoutSignal) {
        return AbortSignal.any([signal, timeoutSignal]);
    }
    return signal ?? timeoutSignal;
};

// Settles as soon as `signal` aborts, rather than once a retry wakes up from its backoff.
const rejectOnAbort = <T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
    if (!signal || signal.aborted) {
        return promise;
    }
    return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
    });
};

// Do a retriable fetch.
export const doRequest = async <T>(opts: RequestOpts): Promise<T> => {
    const {
        auth,
        url,
        method = 'GET',
        getData,
        type = 'text',
        onResponse,
        signal,
        timeout,
        fetchImpl = fetch,
        retryFetchErrors = false,
    } = opts;
    const retryOpts: retry.Options = {
        retries: opts.retries === 0 ? 0 : opts.retries || NB_RETRIES,
        onRetry: opts.onRetry,
        maxTimeout: opts.maxTimeout,
        minTimeout: opts.minTimeout,
    };

    const retryPromise = retry(async (bail: (e: Error) => void, attempt: number) => {
        // The caller cancelled during the backoff: don't start another attempt.
        if (attempt > 1 && signal?.aborted) {
            bail(signal.reason);
            // bail rejects the retry promise; return to stop this attempt.
            return {} as T;
        }

        let response: Response;
        let requestInit: RequestInit;
        let requestHeaders: RequestInit['headers'];
        let contentEncoding: string | undefined;
        try {
            requestInit = {
                method,
                // This is needed for sending body in NodeJS' Fetch.
                // https://github.com/nodejs/node/issues/46221
                duplex: 'half',
            };
            requestHeaders = {
                'X-Datadog-Origin': 'build-plugins',
            };

            // Do auth if present.
            if (auth && 'accessToken' in auth) {
                if (auth.accessToken) {
                    requestHeaders.Authorization = `Bearer ${auth.accessToken}`;
                }
            } else {
                if (auth?.apiKey) {
                    requestHeaders['DD-API-KEY'] = auth.apiKey;
                }

                if (auth?.appKey) {
                    requestHeaders['DD-APPLICATION-KEY'] = auth.appKey;
                }
            }

            if (typeof getData === 'function') {
                const { data, headers } = await getData();
                contentEncoding = headers?.['Content-Encoding'];
                requestInit.body = data;
                requestHeaders = { ...requestHeaders, ...headers };
            }
        } catch (error: any) {
            // We don't want to retry if there is a non-fetch related error.
            bail(error);
            // bail rejects the retry promise; return to stop this attempt.
            return {} as T;
        }

        // A fresh deadline for each attempt, started once the body is ready: a retry must not
        // inherit an expired one, and preparing the body must not count against it.
        const timeoutSignal = timeout === undefined ? undefined : AbortSignal.timeout(timeout);
        const attemptSignal = getAttemptSignal(signal, timeoutSignal);
        // Only this attempt's own deadline makes an abort a timeout: the caller's signal cancels.
        const getTimeoutError = (cause: unknown): Error | undefined => {
            if (!timeoutSignal?.aborted || signal?.aborted) {
                return undefined;
            }
            return new Error(`Request timed out after ${timeout}ms.`, { cause });
        };
        // Cancellation and this attempt's deadline also apply while a body is streaming in.
        // Returns undefined when neither caused `error`.
        const getAbortOutcome = (error: unknown): { error: Error; retry: boolean } | undefined => {
            if (signal?.aborted) {
                return { error: signal.reason ?? error, retry: false };
            }
            const timeoutError = getTimeoutError(error);
            if (timeoutError) {
                return { error: timeoutError, retry: retryFetchErrors };
            }
            return undefined;
        };

        try {
            response = await fetchImpl(url, {
                ...requestInit,
                headers: requestHeaders,
                signal: attemptSignal,
            });
        } catch (error: any) {
            const timeoutError = getTimeoutError(error);
            if (retryFetchErrors && (timeoutError || isRetriableFetchError(error, signal))) {
                throw timeoutError ?? error;
            }
            // Preserve immediate failure unless retries are opted into; respect cancellation.
            bail(timeoutError ?? error);
            // bail rejects the retry promise; return to stop this attempt.
            return {} as T;
        }

        if (!response.ok) {
            // Not instantiating the error here, as it will make Jest throw in the tests.
            let errorMessage = `HTTP ${response.status} ${response.statusText}`;
            try {
                const bodyText = await response.text();
                const details = parseErrorDetails(bodyText);
                if (details) {
                    errorMessage += `\n${details}`;
                }
            } catch (error: unknown) {
                const abortOutcome = getAbortOutcome(error);
                if (abortOutcome?.retry) {
                    throw abortOutcome.error;
                }
                if (abortOutcome) {
                    bail(abortOutcome.error);
                    // bail rejects the retry promise; return to stop this attempt.
                    return {} as T;
                }
                // Otherwise ignore that the body cannot be read, and handle the status below.
            }
            // A proxy or intake that doesn't accept zstd: retry, as the next body will be gzipped.
            if (response.status === 415 && contentEncoding === 'zstd') {
                isZstdRejected = true;
                throw new Error(`${errorMessage}\nFalling back to gzip.`);
            }
            if (ERROR_CODES_NO_RETRY.includes(response.status)) {
                bail(new Error(errorMessage));
                // bail rejects the retry promise; return to stop this attempt.
                return {} as T;
            } else {
                // Trigger the retry.
                throw new Error(errorMessage);
            }
        }

        // Expose the successful response (headers, status) before the body is consumed.
        onResponse?.(response);

        try {
            let result;
            // Await it so we catch any parsing error and bail.
            if (type === 'json') {
                result = await response.json();
            } else {
                result = await response.text();
            }

            return result as T;
        } catch (error: any) {
            const abortOutcome = getAbortOutcome(error);
            if (abortOutcome?.retry) {
                throw abortOutcome.error;
            }
            // We don't want to retry on parsing errors.
            bail(abortOutcome?.error ?? error);
            // bail rejects the retry promise; return to stop this attempt.
            return {} as T;
        }
    }, retryOpts);

    return rejectOnAbort(retryPromise, signal);
};
