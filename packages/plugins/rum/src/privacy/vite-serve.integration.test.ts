// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { datadogVitePlugin } from '@datadog/vite-plugin';
import { outputFile, rm } from '@dd/core/helpers/fs';
import { getUniqueId } from '@dd/core/helpers/strings';
import type { RumOptions } from '@dd/rum-plugin/types';
import { getTempWorkingDir } from '@dd/tests/_jest/helpers/env';
import { defaultPluginOptions } from '@dd/tests/_jest/helpers/mocks';
import path from 'path';
import { createServer, normalizePath, type ViteDevServer } from 'vite';
import vm from 'vm';

// The helpers are only built with the published package, compile them from their source.
jest.mock('@dd/core/helpers/fs', () => {
    const original = jest.requireActual('@dd/core/helpers/fs');
    const { buildSync } = jest.requireActual('esbuild');
    const helpersSource = jest
        .requireActual('path')
        .resolve(__dirname, '../built/privacy-helpers.ts');
    return {
        ...original,
        readFile: (filepath: string) => {
            if (!filepath.endsWith('privacy-helpers.js')) {
                return original.readFile(filepath);
            }
            const { outputFiles } = buildSync({
                entryPoints: [helpersSource],
                bundle: true,
                write: false,
                format: 'esm',
            });
            return Promise.resolve(outputFiles[0].text);
        },
    };
});

const HELPER_URL = '/@id/__datadog-helper-file';
const LITERAL = 'Hello from vite serve';
const INDEX_HTML =
    '<!doctype html><html><head></head><body><script type="module" src="/main.js"></script></body></html>';

// Each copy of the helpers declares the queue name once.
const countHelpers = (code: string) => code.split('"$DD_A_Q"').length - 1;

describe('RUM Privacy Plugin | vite serve', () => {
    let root: string;
    let server: ViteDevServer | undefined;

    const startServer = async (rum: RumOptions = { privacy: {} }) => {
        server = await createServer({
            configFile: false,
            root,
            logLevel: 'silent',
            server: { middlewareMode: true, hmr: false },
            optimizeDeps: { noDiscovery: true },
            plugins: [datadogVitePlugin({ ...defaultPluginOptions, rum })],
        });
        return server;
    };

    const getServedCode = async (devServer: ViteDevServer, url: string) => {
        const result = await devServer.transformRequest(url);
        return result?.code ?? '';
    };

    // Run the modules in the given order, like a browser page would, and read the allowlist.
    const runInPage = (codes: string[]): string[] => {
        const page = vm.createContext({});
        for (const code of codes) {
            vm.runInContext(code, page);
        }
        return Array.from(page.$DD_ALLOW ?? []);
    };

    beforeAll(async () => {
        root = getTempWorkingDir(`rum-privacy-vite-serve-${getUniqueId()}`);
        await outputFile(path.join(root, 'index.html'), INDEX_HTML);
        await outputFile(
            path.join(root, 'main.js'),
            `globalThis.message = ${JSON.stringify(LITERAL)};\n`,
        );
    });

    afterEach(async () => {
        await server?.close();
        server = undefined;
    });

    afterAll(async () => {
        await rm(root);
    });

    test('Should link the helpers once from the HTML', async () => {
        const devServer = await startServer();
        const html = await devServer.transformIndexHtml('/index.html', INDEX_HTML);
        expect(html.split(HELPER_URL)).toHaveLength(2);
        expect(html.indexOf(HELPER_URL)).toBeLessThan(html.indexOf('/main.js'));

        const helpers = await getServedCode(devServer, HELPER_URL);
        expect(countHelpers(helpers)).toBe(1);
    });

    test.each([
        { description: 'helpers first', helpersFirst: true },
        { description: 'module first', helpersFirst: false },
    ])('Should add the strings to $DD_ALLOW with the $description', async ({ helpersFirst }) => {
        const devServer = await startServer();
        const helpers = await getServedCode(devServer, HELPER_URL);
        const main = await getServedCode(devServer, '/main.js');
        expect(main).toContain('$DD_A_Q');

        const allowed = runInPage(helpersFirst ? [helpers, main] : [main, helpers]);
        expect(allowed).toContain(LITERAL.toLocaleLowerCase());
    });

    test('Should keep a single copy of the helpers after a restart', async () => {
        const devServer = await startServer();
        await devServer.restart();
        await devServer.restart();

        const html = await devServer.transformIndexHtml('/index.html', INDEX_HTML);
        expect(html.split(HELPER_URL)).toHaveLength(2);
        const helpers = await getServedCode(devServer, HELPER_URL);
        expect(countHelpers(helpers)).toBe(1);
    });

    test('Should never instrument the helpers', async () => {
        const devServer = await startServer({ privacy: { include: [/.*/] } });
        const helpers = await getServedCode(devServer, HELPER_URL);
        expect(countHelpers(helpers)).toBe(1);
        // Instrumented helpers would add their own strings, like "$DD_A_Q".
        expect(runInPage([helpers])).toEqual([]);
    });

    test('Should not proxy the entries during the dependency scan', async () => {
        const devServer = await startServer();
        // Vite 7+ scans `build.rollupOptions.input` this way and drops entries that aren't files.
        // Vite 6 passes `scan` to the plugins too, but doesn't type it.
        const scanOptions = { isEntry: true, scan: true };
        const resolved = await devServer.environments.client.pluginContainer.resolveId(
            './main.js',
            undefined,
            scanOptions,
        );
        const entry = path.join(root, 'main.js');
        expect(resolved?.id).toBe(normalizePath(entry));
    });
});
