// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { CheckExistsResult, CheckExistsSendBatch } from '@datadog/sourcemaps-shared';
import {
    CHECK_EXISTS_API_PATH,
    CHECK_EXISTS_CONTENT_TYPE,
    CHECK_EXISTS_RETRY_POLICY,
    runCheckExists,
} from '@datadog/sourcemaps-shared';
import { doRequest, getOriginHeaders } from '@dd/core/helpers/request';

export const getCheckExistsUrl = (site: string) => `https://api.${site}${CHECK_EXISTS_API_PATH}`;

export type CheckExistsContext = {
    apiKey: string;
    bundlerName: string;
    site: string;
    version: string;
};

// Asks Datadog which of the debug IDs it already holds a sourcemap for. The shared runner does
// the batching, the deadline and the per-batch failures; this only sends one batch over HTTP.
export const getExistingDebugIds = (
    debugIds: string[],
    context: CheckExistsContext,
): Promise<CheckExistsResult> => {
    const url = getCheckExistsUrl(context.site);
    const originHeaders = getOriginHeaders({
        bundler: context.bundlerName,
        plugin: 'sourcemaps',
        version: context.version,
    });
    const headers = { 'Content-Type': CHECK_EXISTS_CONTENT_TYPE, ...originHeaders };

    const sendBatch: CheckExistsSendBatch = ({ body, signal }) =>
        doRequest<unknown>({
            auth: { apiKey: context.apiKey },
            method: 'POST',
            retries: CHECK_EXISTS_RETRY_POLICY.retries,
            minTimeout: CHECK_EXISTS_RETRY_POLICY.minRetryDelayMs,
            maxTimeout: CHECK_EXISTS_RETRY_POLICY.maxRetryDelayMs,
            // The request only reads, so replaying it after a network error is safe.
            retryFetchErrors: true,
            timeout: CHECK_EXISTS_RETRY_POLICY.attemptTimeoutMs,
            // The shared deadline: it also interrupts a retry waiting on its backoff.
            signal,
            type: 'json',
            url,
            getData: () => ({ data: JSON.stringify(body), headers }),
        });

    return runCheckExists(debugIds, sendBatch);
};
