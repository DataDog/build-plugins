// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type { BuildReport, GetPlugins, Metric, PluginOptions, TimingsReport } from '@dd/core/types';

import { initializeMetricsCollector } from './collector';
import { getUniversalMetrics, getPluginMetrics, getLoaderMetrics } from './common/aggregator';
import { defaultFilters } from './common/filters';
import { getDefaultTags, getMetricsToSend, getTimestamp, validateOptions } from './common/helpers';
import { outputTexts } from './common/output/text';
import { sendMetrics } from './common/sender';
import { PLUGIN_NAME, CONFIG_KEY } from './constants';
import { getEsbuildPlugin } from './esbuild-plugin';
import type { Filter, MetricsOptions } from './types';
import { getWebpackPlugin } from './webpack-plugin';

export { CONFIG_KEY, PLUGIN_NAME };

const TEST_ENV_SKIP_MESSAGE =
    "Won't send metrics to Datadog: running in a test environment (set BUILD_PLUGINS_ENV=production to override).";

export const helpers = {
    filters: defaultFilters,
};

export type types = {
    Filter: Filter;
    Metric: Metric;
    MetricsOptions: MetricsOptions;
};

export const getPlugins: GetPlugins = ({ options, context, stores }) => {
    const log = context.getLogger(PLUGIN_NAME);
    let realBuildEnd: number = 0;
    initializeMetricsCollector(context, stores);

    const validatedOptions = validateOptions(options, context.bundler.name);
    const plugins: PluginOptions[] = [];

    // Webpack and Esbuild specific plugins.
    // LEGACY
    const legacyPlugin: PluginOptions = {
        name: PLUGIN_NAME,
        enforce: 'pre',
        esbuild: getEsbuildPlugin(context, log),
        webpack: getWebpackPlugin(context),
        rspack: getWebpackPlugin(context),
    };

    const timeBuild = log.time('build', { start: false });
    // Identify if we need the legacy plugin.
    const needLegacyPlugin =
        validatedOptions.enableTracing &&
        ['esbuild', 'webpack', 'rspack'].includes(context.bundler.name);
    let timingsReport: TimingsReport | undefined;
    let buildReport: BuildReport;

    const getMetricsToSendFromCollectedMetrics = () => {
        const metrics = new Set(stores.metrics);
        stores.metrics.clear();
        const defaultTags = getDefaultTags(context, validatedOptions.tags);

        return getMetricsToSend(
            metrics,
            validatedOptions.timestamp,
            validatedOptions.filters,
            defaultTags,
            validatedOptions.prefix,
        );
    };

    const sendCollectedMetrics = async () => {
        if (!stores.metrics.size) {
            return;
        }

        const timeMetrics = log.time(`aggregating collected metrics`);
        const metricsToSend = getMetricsToSendFromCollectedMetrics();

        await context.asyncHook('metrics', metricsToSend);
        timeMetrics.end();

        if (context.env === 'test') {
            log.warn(TEST_ENV_SKIP_MESSAGE);
            return;
        }

        const timeSend = log.time('sending collected metrics to Datadog');
        await sendMetrics(
            metricsToSend,
            { apiKey: context.auth.apiKey, site: context.auth.site },
            log,
        );
        timeSend.end();
    };

    const computeMetrics = async () => {
        context.build.end = Date.now();
        context.build.duration = context.build.end - context.build.start!;
        context.build.writeDuration = context.build.end - realBuildEnd;

        const timeMetrics = log.time(`aggregating metrics`);
        const timestamp = validatedOptions.timestamp;

        const timeUniversal = log.time(`aggregate universal metrics`);
        const universalMetrics = getUniversalMetrics(buildReport, timestamp);
        timeUniversal.end();
        const timePlugin = log.time(`aggregate plugins metrics`);
        const pluginMetrics = getPluginMetrics(timingsReport?.tapables, timestamp);
        timePlugin.end();
        const timeLoader = log.time(`aggregate loaders metrics`);
        const loaderMetrics = getLoaderMetrics(timingsReport?.loaders, timestamp);
        timeLoader.end();

        const allMetrics = new Set([...universalMetrics, ...pluginMetrics, ...loaderMetrics]);
        const defaultTags = getDefaultTags(context, validatedOptions.tags);

        const metricsToSend = getMetricsToSend(
            allMetrics,
            timestamp,
            validatedOptions.filters,
            defaultTags,
            validatedOptions.prefix,
        );

        await context.asyncHook('metrics', metricsToSend);

        timeMetrics.end();

        const timeReport = log.time('outputing report');
        outputTexts(context, log, timingsReport);
        timeReport.end();

        if (context.env === 'test') {
            log.warn(TEST_ENV_SKIP_MESSAGE);
            return;
        }

        const timeSend = log.time('sending metrics to Datadog');
        await sendMetrics(
            metricsToSend,
            { apiKey: context.auth.apiKey, site: context.auth.site },
            log,
        );
        timeSend.end();
    };

    // Universal plugin.
    const universalPlugin: PluginOptions = {
        name: 'datadog-universal-metrics-plugin',
        enforce: 'post',
        buildStart() {
            timeBuild.resume();
            context.build.start = context.build.start || Date.now();
            // Set the timestamp to the build start if not provided.
            if (!options[CONFIG_KEY]?.timestamp) {
                validatedOptions.timestamp = getTimestamp(context.build.start);
            }
        },
        buildEnd() {
            timeBuild.end();
            realBuildEnd = Date.now();
        },

        async timings(timings) {
            timingsReport = timings;
            // Once we have both reports, we can compute the metrics.
            if (buildReport) {
                await computeMetrics();
            }
        },

        async buildReport(report) {
            buildReport = report;
            // Once we have both reports (or we don't need the legacy plugin),
            // we can compute the metrics.
            if (timingsReport || !needLegacyPlugin) {
                await computeMetrics();
            }
        },
        async flush() {
            await sendCollectedMetrics();
        },
    };

    if (validatedOptions.enableTracing) {
        plugins.push(legacyPlugin);
    }

    plugins.push(universalPlugin);

    return plugins;
};
