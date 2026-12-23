// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

// Named re-exports, rather than `export *`, so ESM consumers can import them by name from
// the CommonJS build.
export { MAX_DEBUG_IDS_PER_REQUEST, getCheckExistsBatches } from './batches';
export {
    CHECK_EXISTS_API_PATH,
    CHECK_EXISTS_CONCURRENCY,
    CHECK_EXISTS_CONTENT_TYPE,
    CHECK_EXISTS_RETRY_POLICY,
    CHECK_EXISTS_TOTAL_TIMEOUT_MS,
    formatCheckExistsErrors,
    getCheckExistsRequestBody,
    partitionByCheckResult,
    runCheckExists,
} from './check-exists';
export type {
    CheckExistsBatchRequest,
    CheckExistsFailure,
    CheckExistsRequestBody,
    CheckExistsResult,
    CheckExistsSendBatch,
} from './check-exists';
