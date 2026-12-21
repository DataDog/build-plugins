// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    getDDEnvValue,
    getUsedKey,
    isTestEnvironment,
    notifyOnEnvOverrides,
    resolveEnv,
} from '@dd/core/helpers/env';
import type { Env } from '@dd/core/types';
import { clearDatadogEnv } from '@dd/tests/_jest/helpers/datadogEnv';
import { getMockLogger, mockLogFn } from '@dd/tests/_jest/helpers/mocks';

describe('Core Helpers', () => {
    let restoreEnv: () => void;

    beforeEach(() => {
        restoreEnv = clearDatadogEnv();
    });

    afterEach(() => {
        restoreEnv();
    });

    describe('getDDEnvValue', () => {
        const cases = [
            {
                description: 'return undefined when neither variable is set',
                key: 'SITE',
                env: {},
                expected: undefined,
            },
            {
                description: 'prefer DATADOG_ over DD_',
                key: 'SITE',
                env: { DATADOG_SITE: 'datadoghq.eu', DD_SITE: 'us5.datadoghq.com' },
                expected: 'datadoghq.eu',
            },
            {
                description: 'return the empty string when the only variable is empty',
                key: 'SITE',
                env: { DD_SITE: '' },
                expected: '',
            },
            {
                description: 'fall back to DD_ when DATADOG_ is empty',
                key: 'API_KEY',
                env: { DATADOG_API_KEY: '', DD_API_KEY: 'api-key' },
                expected: 'api-key',
            },
            {
                description: 'pass a whitespace-only value through as-is',
                key: 'API_KEY',
                env: { DATADOG_API_KEY: '  ', DD_API_KEY: 'api-key' },
                expected: '  ',
            },
        ] as const;

        test.each(cases)('should $description', ({ key, env, expected }) => {
            Object.assign(process.env, env);
            expect(getDDEnvValue(key)).toBe(expected);
        });
    });

    describe('getUsedKey', () => {
        const cases = [
            {
                description: 'list every set variable',
                env: { DATADOG_SITE: 'datadoghq.eu', DD_SITE: '  ' },
                expected: ['DD_SITE', 'DATADOG_SITE'],
            },
            {
                description: 'skip empty variables',
                env: { DATADOG_SITE: '', DD_SITE: '' },
                expected: [],
            },
        ];

        test.each(cases)('should $description', ({ env, expected }) => {
            Object.assign(process.env, env);
            expect(getUsedKey('SITE')).toEqual(expected);
        });
    });

    describe('notifyOnEnvOverrides', () => {
        const cases = [
            {
                description: 'warn when both variables hold different values',
                env: { DATADOG_SITE: 'datadoghq.eu', DD_SITE: 'us5.datadoghq.com' },
                expectedWarnings: 1,
            },
            {
                description: 'not warn when one of the variables is empty',
                env: { DATADOG_SITE: '', DD_SITE: 'datadoghq.eu' },
                expectedWarnings: 0,
            },
        ];

        test.each(cases)('should $description', ({ env, expectedWarnings }) => {
            Object.assign(process.env, env);
            notifyOnEnvOverrides(getMockLogger());
            const warnings = mockLogFn.mock.calls.filter(([, level]) => level === 'warn');
            expect(warnings).toHaveLength(expectedWarnings);
        });
    });

    describe('isTestEnvironment and resolveEnv', () => {
        type EnvKey =
            | 'BUILD_PLUGINS_ENV'
            | 'JEST_WORKER_ID'
            | 'NODE_ENV'
            | 'NODE_TEST_CONTEXT'
            | 'VITEST';
        let savedBuildPluginsEnv: typeof process.env.BUILD_PLUGINS_ENV;
        let savedJestWorkerId: string | undefined;
        let savedNodeEnv: typeof process.env.NODE_ENV;
        let savedNodeTestContext: string | undefined;
        let savedVitest: string | undefined;

        beforeEach(() => {
            savedBuildPluginsEnv = process.env.BUILD_PLUGINS_ENV;
            savedJestWorkerId = process.env.JEST_WORKER_ID;
            savedNodeEnv = process.env.NODE_ENV;
            savedNodeTestContext = process.env.NODE_TEST_CONTEXT;
            savedVitest = process.env.VITEST;

            delete process.env.BUILD_PLUGINS_ENV;
            delete process.env.JEST_WORKER_ID;
            delete process.env.NODE_ENV;
            delete process.env.NODE_TEST_CONTEXT;
            delete process.env.VITEST;
        });

        afterEach(() => {
            if (savedBuildPluginsEnv === undefined) {
                delete process.env.BUILD_PLUGINS_ENV;
            } else {
                process.env.BUILD_PLUGINS_ENV = savedBuildPluginsEnv;
            }
            if (savedJestWorkerId === undefined) {
                delete process.env.JEST_WORKER_ID;
            } else {
                process.env.JEST_WORKER_ID = savedJestWorkerId;
            }
            if (savedNodeEnv === undefined) {
                delete process.env.NODE_ENV;
            } else {
                process.env.NODE_ENV = savedNodeEnv;
            }
            if (savedNodeTestContext === undefined) {
                delete process.env.NODE_TEST_CONTEXT;
            } else {
                process.env.NODE_TEST_CONTEXT = savedNodeTestContext;
            }
            if (savedVitest === undefined) {
                delete process.env.VITEST;
            } else {
                process.env.VITEST = savedVitest;
            }
        });

        const testEnvCases: {
            description: string;
            env: Partial<Record<EnvKey, string>>;
            expected: boolean;
        }[] = [
            { description: 'be false when no test variables are set', env: {}, expected: false },
            {
                description: 'be false when NODE_ENV is production',
                env: { NODE_ENV: 'production' },
                expected: false,
            },
            {
                description: 'be true when NODE_ENV is test',
                env: { NODE_ENV: 'test' },
                expected: true,
            },
            {
                description: 'be true when NODE_ENV is TEST with whitespace',
                env: { NODE_ENV: ' TEST ' },
                expected: true,
            },
            {
                description: 'be true when JEST_WORKER_ID is set',
                env: { JEST_WORKER_ID: '1' },
                expected: true,
            },
            {
                description: 'be true when VITEST is true',
                env: { VITEST: 'true' },
                expected: true,
            },
            {
                description: 'be true when VITEST is 1',
                env: { VITEST: '1' },
                expected: true,
            },
            {
                description: 'be false when VITEST is false',
                env: { VITEST: 'false' },
                expected: false,
            },
            {
                description: 'be false when VITEST is 0',
                env: { VITEST: '0' },
                expected: false,
            },
            {
                description: 'be false when VITEST is false with whitespace',
                env: { VITEST: ' false ' },
                expected: false,
            },
            {
                description: 'be false when VITEST is whitespace only',
                env: { VITEST: '   ' },
                expected: false,
            },
            {
                description: 'be true when NODE_TEST_CONTEXT is set',
                env: { NODE_TEST_CONTEXT: 'child-v8' },
                expected: true,
            },
        ];

        test.each(testEnvCases)('isTestEnvironment should $description', ({ env, expected }) => {
            Object.assign(process.env, env);
            expect(isTestEnvironment()).toBe(expected);
        });

        const resolveEnvCases: {
            description: string;
            env: Partial<Record<EnvKey, string>>;
            expected: Env;
        }[] = [
            {
                description: 'default to production outside test runners',
                env: {},
                expected: 'production',
            },
            {
                description: 'resolve to test inside a test runner when BUILD_PLUGINS_ENV is unset',
                env: { JEST_WORKER_ID: '1' },
                expected: 'test',
            },
            {
                description: 'resolve to test when BUILD_PLUGINS_ENV is empty inside a test runner',
                env: { BUILD_PLUGINS_ENV: '', JEST_WORKER_ID: '1' },
                expected: 'test',
            },
            {
                description: 'honor explicit BUILD_PLUGINS_ENV=production inside a test runner',
                env: { BUILD_PLUGINS_ENV: 'production', JEST_WORKER_ID: '1', NODE_ENV: 'test' },
                expected: 'production',
            },
            {
                description: 'honor explicit BUILD_PLUGINS_ENV=test outside a test runner',
                env: { BUILD_PLUGINS_ENV: 'test' },
                expected: 'test',
            },
            {
                description: 'honor explicit BUILD_PLUGINS_ENV=development',
                env: { BUILD_PLUGINS_ENV: 'development' },
                expected: 'development',
            },
            {
                description: 'fall back to development for an unrecognized BUILD_PLUGINS_ENV',
                env: { BUILD_PLUGINS_ENV: 'staging' },
                expected: 'development',
            },
        ];

        test.each(resolveEnvCases)('resolveEnv should $description', ({ env, expected }) => {
            Object.assign(process.env, env);
            expect(resolveEnv()).toBe(expected);
        });
    });
});
