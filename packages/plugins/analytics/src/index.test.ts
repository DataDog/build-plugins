// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { INTAKE_HOST, INTAKE_PATH } from '@dd/core/helpers/log';
import { BUNDLERS, runBundlers } from '@dd/tests/_jest/helpers/runBundlers';
import nock from 'nock';

describe('Analytics Plugin', () => {
    describe('Without network error.', () => {
        test('Should submit the data.', async () => {
            const replyMock = jest.fn(() => ({}));

            nock(`https://${INTAKE_HOST}`)
                // Intercept logs submissions.
                .post(`/${INTAKE_PATH}`)
                .times(BUNDLERS.length)
                .reply(200, replyMock);

            await runBundlers({
                customPlugins: ({ context }) => {
                    // Change the env so we DO send the logs.
                    context.env = 'production';
                    return [];
                },
            });

            expect(replyMock).toHaveBeenCalledTimes(BUNDLERS.length);

            nock.cleanAll();
        });

        test('Should not submit data in Jest even when BUILD_PLUGINS_ENV is unset.', async () => {
            const savedBuildPluginsEnv = process.env.BUILD_PLUGINS_ENV;
            delete process.env.BUILD_PLUGINS_ENV;
            const replyMock = jest.fn(() => ({}));

            nock(`https://${INTAKE_HOST}`).post(`/${INTAKE_PATH}`).reply(200, replyMock).persist();

            try {
                await runBundlers({}, {}, [BUNDLERS[0].name]);
            } finally {
                nock.cleanAll();
                if (savedBuildPluginsEnv === undefined) {
                    delete process.env.BUILD_PLUGINS_ENV;
                } else {
                    process.env.BUILD_PLUGINS_ENV = savedBuildPluginsEnv;
                }
            }

            expect(replyMock).not.toHaveBeenCalled();
        });
    });

    describe('With a network error.', () => {
        beforeAll(async () => {
            nock(`https://${INTAKE_HOST}`)
                // Intercept logs submissions.
                .post(`/${INTAKE_PATH}`)
                // Reply with an error.
                .reply(500, 'Network error.')
                .persist();
        });

        afterAll(async () => {
            nock.cleanAll();
        });

        test('Should not throw.', async () => {
            const { errors } = await runBundlers();
            expect(errors).toHaveLength(0);
        });
    });
});
