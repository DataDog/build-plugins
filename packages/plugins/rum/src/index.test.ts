// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { ToInjectItem } from '@dd/core/types';
import { InjectPosition } from '@dd/core/types';
import type { RumOptions } from '@dd/rum-plugin/types';
import { getPlugins } from '@dd/rum-plugin';
import {
    defaultPluginOptions,
    getContextMock,
    getGetPluginsArg,
} from '@dd/tests/_jest/helpers/mocks';
import path from 'path';
import { resolveConfig as resolveViteConfig } from 'vite';

// Mock getInjectionvalue @dd/rum-plugin/sdk to return a given string.
const injectionValue = 'DD_RUM INITIALIZATION';
jest.mock('@dd/rum-plugin/sdk', () => ({
    getInjectionValue: jest.fn(() => injectionValue),
}));

describe('RUM Plugin', () => {
    const run = (config: RumOptions) => {
        const injectSpy = jest.fn((_item: ToInjectItem) => {});
        getPlugins(
            getGetPluginsArg(
                { ...defaultPluginOptions, rum: config },
                getContextMock({ inject: injectSpy }),
            ),
        );
        return injectSpy.mock.calls.map(([item]) => item.value);
    };

    test('Should inject nothing with no config', () => {
        expect(run({})).toHaveLength(0);
    });

    test('Should inject SDK files with sdk config', () => {
        const values = run({ sdk: { applicationId: 'app-id' } });
        expect(values).toHaveLength(2);
        expect(values).toContain(path.resolve('../plugins/rum/src/rum-browser-sdk.js'));
        expect(values).toContain(injectionValue);
    });

    test('Should inject source code context snippet', () => {
        const value = run({
            sourceCodeContext: { service: 'checkout', version: '1.2.3' },
        })[0] as () => string;
        expect(value()).toMatch(
            /(?=.*DD_SOURCE_CODE_CONTEXT)(?=.*"service":"checkout")(?=.*"version":"1\.2\.3")/,
        );
    });

    test('Should inject debug id snippet', () => {
        const value = run({ sourceCodeContext: { debugId: true } })[0] as () => string;
        expect(value()).toMatch(/(?=.*DD_SOURCE_CODE_CONTEXT)(?=.*"ddDebugId":"[0-9a-f-]+")/);
    });

    test('Should not serialize service and version with a debug ID', () => {
        const value = run({ sourceCodeContext: { debugId: true } })[0] as () => string;
        const code = value();

        expect(code).toContain('"ddDebugId"');
        expect(code).not.toContain('"service"');
        expect(code).not.toContain('"version"');
    });

    test('Should serialize service and version alongside a debug ID', () => {
        const value = run({
            sourceCodeContext: {
                debugId: true,
                service: 'checkout',
                version: '1.2.3',
            },
        })[0] as () => string;
        const code = value();

        expect(code).toContain('"ddDebugId"');
        expect(code).toContain('"service":"checkout"');
        expect(code).toContain('"version":"1.2.3"');
    });

    describe('Privacy helpers', () => {
        const privacyHelpers = path.resolve('../plugins/rum/src/privacy-helpers.js');
        const setup = (rum: RumOptions = { privacy: {} }) => {
            const injected: ToInjectItem[] = [];
            const plugins = getPlugins(
                getGetPluginsArg(
                    { ...defaultPluginOptions, rum },
                    getContextMock({ inject: (item) => injected.push(item) }),
                ),
            );
            const resolveConfig = async (env: {
                command: 'build' | 'serve';
                isPreview?: boolean;
            }) => {
                // Let Vite call the plugin's config hook.
                await resolveViteConfig(
                    {
                        configFile: false,
                        logLevel: 'silent',
                        plugins: [{ name: 'rum-privacy', ...plugins[0].vite }],
                    },
                    env.command,
                    undefined,
                    undefined,
                    env.isPreview,
                );
            };
            const getHelpers = () => injected.filter((item) => item.value === privacyHelpers);
            return { injected, getHelpers, resolveConfig };
        };

        test('Should inject the helpers BEFORE by default', () => {
            const { getHelpers } = setup();
            expect(getHelpers()).toEqual([
                expect.objectContaining({ type: 'file', position: InjectPosition.BEFORE }),
            ]);
        });

        test('Should inject the helpers before the SDK', () => {
            const { injected } = setup({ privacy: {}, sdk: { applicationId: 'app-id' } });
            expect(injected.map((item) => item.value)).toEqual([
                privacyHelpers,
                path.resolve('../plugins/rum/src/rum-browser-sdk.js'),
                injectionValue,
            ]);
        });

        test.each([
            { description: 'vite build', command: 'build', expected: InjectPosition.BEFORE },
            { description: 'vite serve', command: 'serve', expected: InjectPosition.MIDDLE },
            {
                description: 'vite preview',
                command: 'serve',
                isPreview: true,
                expected: InjectPosition.BEFORE,
            },
        ] as const)(
            'Should inject the helpers $expected for $description',
            async ({ command, isPreview, expected }) => {
                const { getHelpers, resolveConfig } = setup();
                await resolveConfig({ command, isPreview });
                expect(getHelpers()).toEqual([expect.objectContaining({ position: expected })]);
            },
        );

        test('Should inject the helpers once when Vite resolves the config several times', async () => {
            const { getHelpers, resolveConfig } = setup();
            // Like Vite environments sharing plugins, or a dev server restart.
            await resolveConfig({ command: 'build' });
            await resolveConfig({ command: 'serve' });
            await resolveConfig({ command: 'serve' });
            expect(getHelpers()).toEqual([
                expect.objectContaining({ position: InjectPosition.MIDDLE }),
            ]);
        });
    });
});
