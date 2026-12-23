// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { datadogVitePlugin } from '@datadog/vite-plugin';
import { outputFile, rm } from '@dd/core/helpers/fs';
import { getUniqueId } from '@dd/core/helpers/strings';
import { InjectPosition, type Options } from '@dd/core/types';
import { getTempWorkingDir } from '@dd/tests/_jest/helpers/env';
import { defaultPluginOptions } from '@dd/tests/_jest/helpers/mocks';
import path from 'path';
import {
    build,
    createServer,
    type IndexHtmlTransformHook,
    type InlineConfig,
    type Plugin,
} from 'vite';

const { BEFORE, MIDDLE, AFTER } = InjectPosition;
const BEFORE_URL = '/@id/__datadog-helper-file-before';
const MIDDLE_URL = '/@id/__datadog-helper-file';
const AFTER_URL = '/@id/__datadog-helper-file-after';
const INDEX_HTML =
    '<!doctype html><html><head></head><body><script type="module" src="/main.js"></script></body></html>';

const getScripts = (html: string) =>
    Array.from(html.matchAll(/<script[^>]* src="([^"]+)"/g), ([, src]) => src);

const getLogs = (code: string) => code.match(/log\(.*?\)/g);

// A plugin that adds a script at the start of <head> and another at the end of <body>.
const getHtmlPlugin = (order?: 'pre' | 'post'): Plugin => {
    const name = order ?? 'normal';
    const handler: IndexHtmlTransformHook = () => [
        { tag: 'script', attrs: { src: `/${name}-head.js` }, injectTo: 'head-prepend' },
        { tag: 'script', attrs: { src: `/${name}-body.js` }, injectTo: 'body' },
    ];
    return { name: `html-${name}`, transformIndexHtml: order ? { order, handler } : handler };
};

describe('Injection Plugin | vite serve', () => {
    let root: string;

    const getDatadogPlugin = (positions: InjectPosition[], options: Partial<Options> = {}) =>
        datadogVitePlugin({
            ...defaultPluginOptions,
            customPlugins: ({ context }) => {
                for (const position of positions) {
                    const name = InjectPosition[position];
                    // A trailing comment must not break the served code.
                    context.inject({ type: 'code', position, value: `log("${name}"); // End` });
                }
                // It needs a chunk, so it can't be served.
                context.inject({
                    type: 'code',
                    position: BEFORE,
                    value: (chunk) => `log("PER_CHUNK ${chunk?.isEntry}");`,
                });
                return [];
            },
            ...options,
        });

    const serve = async (config: InlineConfig, url: string = '/index.html') => {
        const server = await createServer({
            configFile: false,
            root,
            logLevel: 'silent',
            server: { middlewareMode: true, hmr: false },
            optimizeDeps: { noDiscovery: true },
            ...config,
        });
        try {
            const html = await server.transformIndexHtml(url, INDEX_HTML);
            const scripts = getScripts(html).filter((src) => !src.endsWith('/@vite/client'));
            const getCode = async (src: string) => {
                const result = await server.transformRequest(src);
                return result?.code ?? '';
            };
            const before = await getCode(BEFORE_URL);
            const middle = await getCode(MIDDLE_URL);
            const after = await getCode(AFTER_URL);
            return { html, scripts, before, middle, after };
        } finally {
            await server.close();
        }
    };

    const buildApp = async (plugin: ReturnType<typeof getDatadogPlugin>) => {
        const result = await build({
            configFile: false,
            root,
            logLevel: 'silent',
            plugins: [plugin],
            build: { write: false },
        });
        const { output } = 'output' in result ? result : { output: [] };
        const html = output.find((file) => file.fileName === 'index.html');
        const chunk = output.find((file) => file.type === 'chunk');
        return {
            html: html && 'source' in html ? String(html.source) : '',
            code: chunk && 'code' in chunk ? chunk.code : '',
        };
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
        const plugin = getDatadogPlugin([AFTER, MIDDLE, BEFORE]);
        const { scripts, before, middle, after } = await serve({ plugins: [plugin] });
        expect(scripts).toEqual([BEFORE_URL, MIDDLE_URL, '/main.js', AFTER_URL]);
        expect(getLogs(before)).toEqual(['log("BEFORE")']);
        expect(getLogs(middle)).toEqual(['log("MIDDLE")']);
        expect(getLogs(after)).toEqual(['log("AFTER")']);
    });

    test('Should not add script tags without static injections', async () => {
        const plugin = getDatadogPlugin([]);
        const { scripts } = await serve({ plugins: [plugin] });
        expect(scripts).toEqual(['/main.js']);
    });

    test.each([
        { description: 'before', datadogFirst: false },
        { description: 'after', datadogFirst: true },
    ])(
        'Should wrap the scripts of HTML plugins listed $description ours',
        async ({ datadogFirst }) => {
            const datadogPlugin = getDatadogPlugin([BEFORE, AFTER]);
            const htmlPlugins = [getHtmlPlugin('pre'), getHtmlPlugin(), getHtmlPlugin('post')];
            const plugins = datadogFirst
                ? [datadogPlugin, htmlPlugins]
                : [htmlPlugins, datadogPlugin];
            const { scripts } = await serve({ plugins });

            expect(scripts).toHaveLength(9);
            expect(scripts[0]).toBe(BEFORE_URL);
            expect(scripts[8]).toBe(AFTER_URL);
        },
    );

    test.each([
        { base: '/sub/', url: '/index.html', prefix: '/sub' },
        { base: '/sub/', url: '/nested/page.html', prefix: '/sub' },
        { base: './', url: '/nested/page.html', prefix: '' },
    ])('Should prefix the URLs with base "$base" on $url', async ({ base, url, prefix }) => {
        const plugin = getDatadogPlugin([BEFORE, MIDDLE, AFTER]);
        const { scripts } = await serve({ base, plugins: [plugin] }, url);
        const expected = [BEFORE_URL, MIDDLE_URL, '/main.js', AFTER_URL];
        expect(scripts).toEqual(expected.map((src) => `${prefix}${src}`));
    });

    test('Should set the CSP nonce on the script tags', async () => {
        const plugin = getDatadogPlugin([BEFORE, AFTER]);
        const { html } = await serve({ html: { cspNonce: 'test-nonce' }, plugins: [plugin] });
        const tags = html.match(/<script[^>]*__datadog-helper-file[^>]*>/g) ?? [];
        expect(tags).toHaveLength(2);
        for (const tag of tags) {
            expect(tag).toContain('nonce="test-nonce"');
        }
    });

    test('Should not let other plugins transform the injected code', async () => {
        const transformedIds: string[] = [];
        const datadogPlugin = getDatadogPlugin([], {
            liveDebugger: { enable: true, fileExtensions: 'all' },
            customPlugins: ({ context }) => {
                for (const position of [BEFORE, AFTER]) {
                    const value = 'globalThis.greet = function greet(name) { return name; };';
                    context.inject({ type: 'code', position, value });
                }
                return [];
            },
        });
        const otherPlugin: Plugin = {
            name: 'other-plugin',
            transform(_code, id) {
                // The convention to leave the virtual modules of other plugins alone.
                if (!id.startsWith('\0')) {
                    transformedIds.push(id);
                }
            },
        };
        const { before, after } = await serve({ plugins: [datadogPlugin, otherPlugin] });

        for (const code of [before, after]) {
            expect(code).toContain('function greet(name)');
            expect(code).not.toContain('$dd_p');
        }
        expect(transformedIds.filter((id) => /-(before|after)/.test(id))).toEqual([]);
    });

    test('Should keep injecting in the chunks for a build', async () => {
        const plugin = getDatadogPlugin([BEFORE, AFTER]);
        const { html, code } = await buildApp(plugin);
        expect(html).toContain('<script');
        expect(html).not.toContain('__datadog-helper-file');
        expect(getLogs(code)).toEqual([
            'log("PER_CHUNK true")',
            'log("BEFORE")',
            'log("APP")',
            'log("AFTER")',
        ]);
    });

    test('Should serve and build with the same plugin instance', async () => {
        const plugin = getDatadogPlugin([BEFORE, AFTER]);
        const { scripts, before } = await serve({ plugins: [plugin] });
        const { html, code } = await buildApp(plugin);
        expect(scripts).toEqual([BEFORE_URL, '/main.js', AFTER_URL]);
        expect(getLogs(before)).toEqual(['log("BEFORE")']);
        expect(html).not.toContain('__datadog-helper-file');
        expect(code.split('log("BEFORE")')).toHaveLength(2);
    });
});
