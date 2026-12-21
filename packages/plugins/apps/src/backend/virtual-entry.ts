// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    ACTION_CATALOG_IMPORT,
    CONNECTION_LABELS_IMPORT,
    DATADOG_APPS_BACKEND_IMPORT,
    SET_BACKEND_CONTEXT_SNIPPET,
    SET_EXECUTE_ACTION_SNIPPET,
    isActionCatalogInstalled,
    isDatadogAppsBackendInstalled,
} from './shared';

// An alias, so an export named like one of the entry's own imports can't redeclare it.
export const BACKEND_FUNCTION_ALIAS = '__ddBackendFunction';

/**
 * A triggered run (a Workflow Automation trigger, through the datadog-apps-function template) gets
 * the app's context in $.Variables.datadogApps rather than at the top of $, so the function step also
 * sees the event in $.Trigger. Only the args are taken from it: Workflow Automation's own $.Source says
 * what started the run (mcp, monitor, scheduled...) and already has the users the SDK needs. A
 * scheduled run has no initiator, so it gets the run-as user, as an app call by that user would.
 */
export const TRIGGERED_RUN_CONTEXT_SNIPPET = `\
    const __ddApp = $.Variables?.datadogApps;
    if (__ddApp) {
        const __ddSource = $.Source?.runAsUser?.id
            ? { ...$.Source, initiator: $.Source.initiator?.id ? $.Source.initiator : $.Source.runAsUser }
            : __ddApp.Source;
        $ = { ...$, backendFunctionArgs: __ddApp.backendFunctionArgs, Source: __ddSource };
    }`;

/**
 * Generate the virtual entry source for a backend function.
 * The host bundler resolves imports, so no export-stripping is needed.
 * `hasConnectionLabelsHelper` is whether action-catalog's connection label helper loaded.
 */
export function generateVirtualEntryContent(
    functionName: string,
    entryPath: string,
    projectRoot: string,
    hasConnectionLabelsHelper: boolean,
): string {
    const lines: string[] = [];
    const hasDatadogAppsBackendRuntime = isDatadogAppsBackendInstalled(projectRoot);

    lines.push(
        `import { ${functionName} as ${BACKEND_FUNCTION_ALIAS} } from ${JSON.stringify(entryPath)};`,
    );

    if (hasDatadogAppsBackendRuntime) {
        lines.push(DATADOG_APPS_BACKEND_IMPORT);
    }

    if (isActionCatalogInstalled(projectRoot)) {
        lines.push(ACTION_CATALOG_IMPORT);
        if (hasConnectionLabelsHelper) {
            lines.push(CONNECTION_LABELS_IMPORT);
        }
    }

    lines.push('');
    lines.push('/** @param {import("./context.types").Context} $ */');
    lines.push('export async function main($) {');
    lines.push(TRIGGERED_RUN_CONTEXT_SNIPPET);
    lines.push('    globalThis.$ = $;');
    lines.push('');
    if (hasDatadogAppsBackendRuntime) {
        lines.push('    // Supply the backend runtime context');
        lines.push(SET_BACKEND_CONTEXT_SNIPPET);
        lines.push('');
    }
    lines.push(`    // Register the $.Actions-based implementation for executeAction`);
    lines.push(SET_EXECUTE_ACTION_SNIPPET);
    lines.push('');
    lines.push('    const args = $.backendFunctionArgs ?? [];');
    lines.push(`    const result = await ${BACKEND_FUNCTION_ALIAS}(...args);`);
    lines.push('    return result;');
    lines.push('}');

    return lines.join('\n');
}

/**
 * Generate the virtual entry source for a backend function (dev server).
 * Identical to production: args are read from $.backendFunctionArgs at runtime.
 */
export function generateDevVirtualEntryContent(
    functionName: string,
    entryPath: string,
    projectRoot: string | undefined,
    hasConnectionLabelsHelper: boolean,
): string {
    return generateVirtualEntryContent(
        functionName,
        entryPath,
        projectRoot ?? process.cwd(),
        hasConnectionLabelsHelper,
    );
}
