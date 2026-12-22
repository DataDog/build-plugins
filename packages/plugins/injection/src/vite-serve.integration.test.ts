// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { datadogVitePlugin } from '@datadog/vite-plugin';
import { outputFile, rm } from '@dd/core/helpers/fs';
import { getUniqueId } from '@dd/core/helpers/strings';
import { InjectPosition } from '@dd/core/types';
import { getTempWorkingDir } from '@dd/tests/_jest/helpers/env';
import { defaultPluginOptions } from '@dd/tests/_jest/helpers/mocks';
import path from 'path';
import { build, createServer, type InlineConfig } from 'vite';

const BEFORE_URL = '/@id/__datadog-helper-file-before';
const MIDDLE_URL = '/@id/__datadog-helper-file';
const AFTER_URL = '/@id/__datadog-helper-file-after';
const INDEX_HTML =
    '<!doctype html><html><head></head><body><script type="module" src="/main.js"></script></body></html>';

const getScripts = (html: string) =>
    Array.from(html.matchAll(/<script[^>]* src="([^"]+)"/g), ([, src]) => src);

describe('Injection Plugin | vite serve', () => {
    let root: string;

    const getConfig = (positions: InjectPosition[]): InlineConfig => ({
        configFile: false,
        root,
        logLevel: 'silent',
        plugins: [
            datadogVitePlugin({
                ...defaultPluginOptions,
                customPlugins: ({ context }) => {
                    for (const position of positions) {
                        const name = InjectPosition[position];
                        context.inject({ type: 'code', position, value: `log("${name}");` });
                    }
                    // It needs a chunk, so it can't be served.
                    context.inject({
                        type: 'code',
                        position: InjectPosition.BEFORE,
                        value: (chunk) => `log("PER_CHUNK ${chunk?.isEntry}");`,
                    });
                    return [];
                },
            }),
        ],
    });

    const serve = async (positions: InjectPosition[]) => {
        const server = await createServer({
            ...getConfig(positions),
            server: { middlewareMode: true, hmr: false },
            optimizeDeps: { noDiscovery: true },
        });
        const html = await server.transformIndexHtml('/index.html', INDEX_HTML);
        const scripts = getScripts(html).filter((src) => src !== '/@vite/client');
        const codes: string[] = [];
        for (const src of scripts) {
            const result = await server.transformRequest(src);
            codes.push(result?.code ?? '');
        }
        await server.close();
        return { scripts, logs: codes.map((code) => code.match(/log\(.*?\)/g)) };
    };

    beforeAll(async () => {
        root = getTempWorkingDir(`injection-vite-serve-${getUniqueId()}`);
        await outputFile(path.join(root, 'index.html'), INDEX_HTML);
        await outputFile(path.join(root, 'main.js'), 'log("APP");\n');
    });

    afterAll(async () => {
        await rm(root);
    });

    test('Should serve each static injection once, around the app', async () => {
        // Injected in the reverse order, the position should win.
        const { AFTER, MIDDLE, BEFORE } = InjectPosition;
        const { scripts, logs } = await serve([AFTER, MIDDLE, BEFORE]);
        expect(scripts).toEqual([BEFORE_URL, MIDDLE_URL, '/main.js', AFTER_URL]);
        expect(logs).toEqual([
            ['log("BEFORE")'],
            ['log("MIDDLE")'],
            ['log("APP")'],
            ['log("AFTER")'],
        ]);
    });

    test('Should not add script tags without static injections', async () => {
        const { scripts } = await serve([]);
        expect(scripts).toEqual(['/main.js']);
    });

    test('Should keep injecting in the chunks for a build', async () => {
        const { BEFORE, AFTER } = InjectPosition;
        const result = await build({ ...getConfig([BEFORE, AFTER]), build: { write: false } });
        const { output } = 'output' in result ? result : { output: [] };
        const html = output.find((file) => file.fileName === 'index.html');
        const chunk = output.find((file) => file.type === 'chunk');

        expect(html && 'source' in html && html.source).not.toContain('__datadog-helper-file');
        expect(chunk && 'code' in chunk && chunk.code.match(/log\(.*?\)/g)).toEqual([
            'log("PER_CHUNK true")',
            'log("BEFORE")',
            'log("APP")',
            'log("AFTER")',
        ]);
    });
});
