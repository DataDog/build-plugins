# Datadog Sourcemaps Shared

Sourcemap logic shared by the [Datadog build plugins](/README.md) and [datadog-ci](https://github.com/DataDog/datadog-ci).

> [!IMPORTANT]
> This package is meant for Datadog's own tools. Its API can change without notice, so don't depend on it directly.

## Duplicate check (`check_exists`)

Before uploading sourcemaps, the tools ask Datadog which debug IDs it already holds and skip those sourcemaps.
Each tool provides the HTTP transport (auth, headers, retries per `CHECK_EXISTS_RETRY_POLICY`); this package does the rest.

-   `runCheckExists(debugIds, sendBatch)`: deduplicates the debug IDs into batches of `MAX_DEBUG_IDS_PER_REQUEST`, sends up to `CHECK_EXISTS_CONCURRENCY` at once, and passes one `CHECK_EXISTS_TOTAL_TIMEOUT_MS` deadline signal to every batch. It never rejects: a failed batch, including one cut off by the deadline, is listed in `failures`. It returns by the deadline even if the transport ignores the signal.
-   `partitionByCheckResult(items, getDebugId, result)`: splits items into `existing`, `toUpload`, and `unchecked` (the part of `toUpload` whose batch failed).
-   `formatCheckExistsErrors(failures)`: the distinct error messages, joined with ` | `.
-   `getCheckExistsRequestBody(debugIds)` and `getCheckExistsBatches(debugIds)`: the request body and the batching.
-   `CHECK_EXISTS_API_PATH`, `CHECK_EXISTS_CONTENT_TYPE`: the endpoint's path on `https://api.<site>` and its content type.
