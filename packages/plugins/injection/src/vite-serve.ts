// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { INJECTED_FILE } from '@dd/core/constants';
import { InjectPosition, type PluginOptions } from '@dd/core/types';

import { VITE_SERVE_PLUGIN_NAME } from './constants';
import { getContentToInject } from './helpers';
import type { ContentsToInject } from './types';

// Use "INJECTED_FILE" so they get flagged by isInjectionFile().
const SERVED_FILES = [
    { id: `${INJECTED_FILE}-before`, position: InjectPosition.BEFORE, injectTo: 'head-prepend' },
    { id: `${INJECTED_FILE}-after`, position: InjectPosition.AFTER, injectTo: 'body' },
] as const;

const findServedFile = (id: string) => SERVED_FILES.find((file) => id.includes(file.id));

/**
 * `vite serve` renders no chunks, so `renderChunk` can't inject BEFORE and AFTER.
 * Load them from the HTML instead, around all its other scripts.
 */
export const getViteServePlugin = (contentsToInject: ContentsToInject): PluginOptions => ({
    name: VITE_SERVE_PLUGIN_NAME,
    // Along with `order: 'post'`, add the tags after the other plugins added theirs.
    enforce: 'post',
    vite: {
        // 'pre' to handle these files before the main injection plugin, which only serves MIDDLE.
        resolveId: {
            order: 'pre',
            handler(source) {
                const file = findServedFile(source);
                // The \0 prefix tells the other plugins not to transform the module.
                return file ? `\0${file.id}` : null;
            },
        },
        load: {
            order: 'pre',
            handler(id) {
                const file = findServedFile(id);
                return file ? getContentToInject(contentsToInject, file.position) : null;
            },
        },
        transformIndexHtml: {
            order: 'post',
            handler(_html, { server }) {
                // There is no server in a build, where `renderChunk` injects.
                if (!server) {
                    return [];
                }
                // Vite only adds the base to the tags of the 'pre' hooks.
                const { base } = server.config;
                return SERVED_FILES.filter(({ position }) =>
                    getContentToInject(contentsToInject, position),
                ).map(({ id, injectTo }) => ({
                    tag: 'script',
                    attrs: { type: 'module', src: `${base}@id/${id}` },
                    injectTo,
                }));
            },
        },
    },
});
