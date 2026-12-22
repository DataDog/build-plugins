// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

/* global globalThis */

import * as shared from '@dd/apps-plugin/backend/shared';
import {
    BACKEND_FUNCTION_ALIAS,
    generateDevVirtualEntryContent,
    generateVirtualEntryContent,
} from '@dd/apps-plugin/backend/virtual-entry';

const PROJECT_ROOT = '/project';

describe('Backend Functions - generateVirtualEntryContent', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
    });

    describe('without action-catalog', () => {
        beforeEach(() => {
            jest.spyOn(shared, 'isActionCatalogInstalled').mockReturnValue(false);
            jest.spyOn(shared, 'isDatadogAppsBackendInstalled').mockReturnValue(false);
        });

        test('Should import the function by name from the entry path', () => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/backend/handler.ts',
                PROJECT_ROOT,
                false,
            );
            expect(result).toContain(
                `import { myHandler as ${BACKEND_FUNCTION_ALIAS} } from "/src/backend/handler.ts"`,
            );
        });

        test('Should export an async main($) function', () => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                false,
            );
            expect(result).toContain('export async function main($)');
        });

        test('Should set globalThis.$ = $', () => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                false,
            );
            expect(result).toContain('globalThis.$ = $');
        });

        test('Should read args from $.backendFunctionArgs (no source-text substitution)', () => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                false,
            );
            expect(result).toContain('const args = $.backendFunctionArgs ?? [];');
            // The previous design textually substituted args into a single-quoted
            // string literal, which allowed `'` in user input to break out and
            // inject arbitrary JS. The generated script must never wrap a host
            // template expression inside a quoted string.
            // eslint-disable-next-line no-template-curly-in-string
            expect(result).not.toContain('${backendFunctionArgs}');
            expect(result).not.toContain('JSON.parse(');
        });

        test('Should call the function with spread args', () => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                false,
            );
            expect(result).toContain(`await ${BACKEND_FUNCTION_ALIAS}(...args)`);
        });

        test('Should include the setExecuteActionImplementation bridge snippet', () => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                false,
            );
            expect(result).toContain('typeof setExecuteActionImplementation');
        });

        test('Should not include action-catalog import', () => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                false,
            );
            expect(result).not.toContain("from '@datadog/action-catalog");
        });

        test('Should not include Datadog Apps backend context setup', () => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                false,
            );
            expect(result).not.toContain('@datadog/apps-backend/runtime');
            expect(result).not.toContain('setBackend(buildRuntimeFromJsFunctionWithActions($))');
        });
    });

    describe('with action-catalog', () => {
        beforeEach(() => {
            jest.spyOn(shared, 'isActionCatalogInstalled').mockReturnValue(true);
            jest.spyOn(shared, 'isDatadogAppsBackendInstalled').mockReturnValue(false);
        });

        test('Should include action-catalog import', () => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                false,
            );
            expect(result).toContain(
                "import { setExecuteActionImplementation } from '@datadog/action-catalog/action-execution'",
            );
        });

        test('Should still include the bridge snippet', () => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                false,
            );
            expect(result).toContain('typeof setExecuteActionImplementation');
        });

        test.each([
            { description: 'import the connection label helper', installed: true },
            { description: 'not import the helper an older version lacks', installed: false },
        ])('Should $description', ({ installed }) => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                installed,
            );
            expect(result.includes(shared.CONNECTION_LABELS_IMPORT)).toBe(installed);
        });
    });

    test('Should not import the connection label helper without action-catalog', () => {
        jest.spyOn(shared, 'isActionCatalogInstalled').mockReturnValue(false);
        jest.spyOn(shared, 'isDatadogAppsBackendInstalled').mockReturnValue(false);
        const result = generateVirtualEntryContent(
            'myHandler',
            '/src/handler.ts',
            PROJECT_ROOT,
            true,
        );
        expect(result).not.toContain('@datadog/action-catalog/connection-labels');
    });

    describe('with @datadog/apps-backend', () => {
        beforeEach(() => {
            jest.spyOn(shared, 'isActionCatalogInstalled').mockReturnValue(false);
            jest.spyOn(shared, 'isDatadogAppsBackendInstalled').mockReturnValue(true);
        });

        test('Should import and set the backend context before calling the handler', () => {
            const result = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                false,
            );

            expect(result).toContain(
                "import { buildRuntimeFromJsFunctionWithActions } from '@datadog/apps-backend/runtime/jsFunctionWithActions'",
            );
            expect(result).toContain("import { setBackend } from '@datadog/apps-backend/runtime'");
            expect(
                result.indexOf('setBackend(buildRuntimeFromJsFunctionWithActions($))'),
            ).toBeGreaterThan(result.indexOf('globalThis.$ = $'));
            expect(result.indexOf(`await ${BACKEND_FUNCTION_ALIAS}(...args)`)).toBeGreaterThan(
                result.indexOf('setBackend(buildRuntimeFromJsFunctionWithActions($))'),
            );
        });
    });

    test.each([
        'readResolvedConnections',
        'swapConnectionLabel',
        'setExecuteActionImplementation',
        'setBackend',
        'buildRuntimeFromJsFunctionWithActions',
    ])('Should not redeclare a generated import when the function is named %s', (functionName) => {
        jest.spyOn(shared, 'isActionCatalogInstalled').mockReturnValue(true);
        jest.spyOn(shared, 'isDatadogAppsBackendInstalled').mockReturnValue(true);
        const result = generateVirtualEntryContent(
            functionName,
            '/src/handler.ts',
            PROJECT_ROOT,
            true,
        );

        const importLines = result.split('\n').filter((line) => line.startsWith('import {'));
        const bindings = importLines.flatMap((line) => {
            const specifiers = line.slice(line.indexOf('{') + 1, line.indexOf('}')).split(',');
            return specifiers.map((specifier) =>
                specifier
                    .trim()
                    .split(/\s+as\s+/)
                    .pop(),
            );
        });
        expect(new Set(bindings).size).toBe(bindings.length);
    });

    test('Should escape entry paths with special characters', () => {
        jest.spyOn(shared, 'isActionCatalogInstalled').mockReturnValue(false);
        jest.spyOn(shared, 'isDatadogAppsBackendInstalled').mockReturnValue(false);
        const result = generateVirtualEntryContent(
            'handler',
            '/path/with "quotes"/handler.ts',
            PROJECT_ROOT,
            false,
        );
        expect(result).toContain('from "/path/with \\"quotes\\"/handler.ts"');
    });
});

describe('Backend Functions - generateDevVirtualEntryContent', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.spyOn(shared, 'isActionCatalogInstalled').mockReturnValue(false);
        jest.spyOn(shared, 'isDatadogAppsBackendInstalled').mockReturnValue(false);
    });

    test('Should produce identical output to generateVirtualEntryContent', () => {
        // Dev and prod share the same runtime contract ($.backendFunctionArgs),
        // so the dev codegen must produce the same source as production.
        jest.spyOn(shared, 'isActionCatalogInstalled').mockReturnValue(true);
        const dev = generateDevVirtualEntryContent('greet', '/src/greet.ts', PROJECT_ROOT, true);
        const prod = generateVirtualEntryContent('greet', '/src/greet.ts', PROJECT_ROOT, true);
        expect(dev).toBe(prod);
    });

    test('Should read args from $.backendFunctionArgs', () => {
        const result = generateDevVirtualEntryContent(
            'greet',
            '/src/greet.ts',
            PROJECT_ROOT,
            false,
        );
        expect(result).toContain('const args = $.backendFunctionArgs ?? [];');
        // eslint-disable-next-line no-template-curly-in-string
        expect(result).not.toContain('${backendFunctionArgs}');
    });
});

/**
 * The bug being fixed: previously, args were substituted as JSON text into a
 * single-quoted JS string literal. Any string arg containing `'` broke out of
 * the literal — both a runtime parser error and a code-injection vector.
 *
 * These tests evaluate the generated `main` function against adversarial
 * inputs to confirm values now round-trip losslessly via the $ context.
 */
describe('Backend Functions - args round-trip via $.backendFunctionArgs', () => {
    beforeEach(() => {
        jest.restoreAllMocks();
        jest.spyOn(shared, 'isActionCatalogInstalled').mockReturnValue(false);
        jest.spyOn(shared, 'isDatadogAppsBackendInstalled').mockReturnValue(false);
    });

    // Extract the body of the generated `main($)` function so we can eval it
    // directly with a custom $ that includes a mocked handler import.
    function buildMainFromSource(source: string, handler: (...args: unknown[]) => unknown) {
        // The generated source has `import { handler } from "..."` at the top,
        // which we can't execute outside a module system. Strip imports and
        // inject the handler via $ instead.
        const body = source
            .split('\n')
            .filter((line) => !line.trimStart().startsWith('import '))
            .join('\n')
            // Replace the call site with a $-bound handler we control.
            .replace(`await ${BACKEND_FUNCTION_ALIAS}(...args)`, 'await $.__handler(...args)');
        // The generated code declares globalThis.$, which has no effect in this
        // sandbox but is harmless. Wrap the body so we can return main().
        const wrapper = `${body}\nreturn main($);`;
        // eslint-disable-next-line @typescript-eslint/no-implied-eval, no-new-func
        const fn = new Function(
            '$',
            wrapper.replace(/export async function main/, 'async function main'),
        );
        return ($: Record<string, unknown>) => fn({ ...$, __handler: handler });
    }

    const adversarialInputs = [
        { description: 'single quote', value: "don't break" },
        { description: 'double quote', value: 'has "quotes" in it' },
        { description: 'backslash', value: 'C:\\path\\to\\file' },
        // eslint-disable-next-line no-template-curly-in-string
        { description: 'template-literal syntax', value: '${alert(1)}' },
        { description: 'newlines and tabs', value: 'line1\nline2\tcol' },
        { description: 'emoji', value: '😀' },
        { description: 'injection attempt', value: "'); alert(1); //" },
    ];

    test.each(adversarialInputs)(
        'Should pass $description through unchanged',
        async ({ value }) => {
            const source = generateVirtualEntryContent(
                'myHandler',
                '/src/handler.ts',
                PROJECT_ROOT,
                false,
            );
            let received: unknown;
            const handler = (arg: unknown) => {
                received = arg;
                return 'ok';
            };
            const main = buildMainFromSource(source, handler);
            const result = await main({ backendFunctionArgs: [value] });
            expect(received).toBe(value);
            expect(result).toBe('ok');
        },
    );

    test('Should default to [] when backendFunctionArgs is absent', async () => {
        const source = generateVirtualEntryContent(
            'myHandler',
            '/src/handler.ts',
            PROJECT_ROOT,
            false,
        );
        let received: unknown[] | undefined;
        const handler = (...args: unknown[]) => {
            received = args;
            return 'ok';
        };
        const main = buildMainFromSource(source, handler);
        await main({});
        expect(received).toEqual([]);
    });

    const kelly = { id: 'u-1', orgId: 'o-1', name: 'Kelly', email: 'k@example.com' };
    const triggerConfig = {
        triggers: [{ scheduleTrigger: { rruleExpression: 'FREQ=HOURLY' } }],
        args: { full: true },
    };
    const run = async ($: Record<string, unknown>, config: typeof triggerConfig | undefined) => {
        const source = generateVirtualEntryContent(
            'myHandler',
            '/src/handler.ts',
            PROJECT_ROOT,
            false,
            config,
        );
        let received: unknown[] | undefined;
        let seen: Record<string, unknown> | undefined;
        const handler = (...args: unknown[]) => {
            received = args;
            seen = (globalThis as { $?: Record<string, unknown> }).$;
            return 'ok';
        };
        await buildMainFromSource(source, handler)($);
        delete (globalThis as { $?: unknown }).$;
        return { received, seen };
    };

    test("Should call a triggered run with the config's args and keep Workflow Automation's context", async () => {
        const wfaSource = {
            type: 'mcp',
            mcp: { invocation_context: 'demo' },
            initiator: kelly,
            runAsUser: kelly,
        };
        const { received, seen } = await run(
            { WorkflowId: 'wf-1', Source: wfaSource, Trigger: { input: 1 } },
            triggerConfig,
        );

        expect(received).toEqual([{ full: true }]);
        expect(seen?.Source).toEqual(wfaSource);
        expect(seen?.Trigger).toEqual({ input: 1 });
    });

    test('Should call a triggered run with {} when the config has no args', async () => {
        const { received } = await run(
            { WorkflowId: 'wf-1', Source: { initiator: kelly, runAsUser: kelly } },
            { triggers: triggerConfig.triggers } as typeof triggerConfig,
        );

        expect(received).toEqual([{}]);
    });

    test('Should use the run-as user as the initiator of a scheduled run', async () => {
        const empty = { id: '', orgId: '', name: '', email: '' };
        const { seen } = await run(
            {
                WorkflowId: 'wf-1',
                Source: { type: 'scheduled', initiator: empty, runAsUser: kelly },
            },
            triggerConfig,
        );

        expect(seen?.Source).toEqual({ type: 'scheduled', initiator: kelly, runAsUser: kelly });
    });

    test("Should call a triggered function from the app with the app's args", async () => {
        const appSource = { initiator: kelly, runAsUser: kelly };
        const { received, seen } = await run(
            { backendFunctionArgs: ['from the app'], Source: appSource },
            triggerConfig,
        );

        expect(received).toEqual(['from the app']);
        expect(seen?.Source).toEqual(appSource);
    });

    test('Should leave out the triggered run code for a function without triggers', () => {
        const source = generateVirtualEntryContent(
            'myHandler',
            '/src/handler.ts',
            PROJECT_ROOT,
            false,
        );

        expect(source).not.toContain('WorkflowId');
    });
});
