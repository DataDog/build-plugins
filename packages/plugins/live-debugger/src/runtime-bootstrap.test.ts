// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import {
    LIVE_DEBUGGER_ABI,
    LIVE_DEBUGGER_CATCH_GLOBAL,
    LIVE_DEBUGGER_PROBES_GLOBAL,
} from '@dd/core/constants';
import { getChunkDebugId } from '@dd/core/helpers/debugId';
import type { ChunkInfo } from '@dd/core/types';
import vm from 'vm';

import { getRuntimeBootstrap, LIVE_DEBUGGER_ABI_BIT } from './runtime-bootstrap';

const BUILD_METADATA_GLOBAL = '__DD_LIVE_DEBUGGER_BUILD__';

// The vm returns objects from another realm, so normalize via JSON.
const readBuildMetadata = (globalScope: vm.Context): unknown => {
    const serialized = JSON.stringify(globalScope[BUILD_METADATA_GLOBAL]);
    return JSON.parse(serialized);
};

const getChunk = (sourceOrHash: string): ChunkInfo => ({
    sourceOrHash,
    fileName: `${sourceOrHash}.js`,
    isEntry: false,
});

// Execute a bootstrap snippet in strict mode (matching ESM chunks) inside the given context.
const runStrict = (code: string, globalScope: vm.Context): void => {
    vm.runInContext(`'use strict';\n${code}`, globalScope);
};

// Run the given chunk bootstraps, in order, in the same fresh global scope and return it.
const runInFreshGlobal = (...codes: string[]): vm.Context => {
    const globalScope = vm.createContext({});
    for (const code of codes) {
        runStrict(code, globalScope);
    }
    return globalScope;
};

describe('Live Debugger ABI constants', () => {
    test('should expose versioned ABI 1 globals', () => {
        expect(LIVE_DEBUGGER_ABI).toBe(1);
        expect(LIVE_DEBUGGER_PROBES_GLOBAL).toBe('$dd1');
        expect(LIVE_DEBUGGER_CATCH_GLOBAL).toBe('$dc1');
    });
});

describe('getRuntimeBootstrap', () => {
    const chunk = getChunk('console.log("chunk");');
    const chunkDebugId = getChunkDebugId(chunk);

    const cases = [
        {
            description: 'expose the chunk debug ID and ABI bitmask',
            options: { service: undefined, debugId: true },
            chunk,
            expected: { debugId: chunkDebugId, abis: LIVE_DEBUGGER_ABI_BIT },
        },
        {
            description: 'expose the service, chunk debug ID, and ABI bitmask',
            options: { service: 'checkout', debugId: true },
            chunk,
            expected: { service: 'checkout', debugId: chunkDebugId, abis: LIVE_DEBUGGER_ABI_BIT },
        },
        {
            description: 'expose the service and ABI bitmask when debug IDs are disabled',
            options: { service: 'checkout', debugId: false },
            chunk,
            expected: { service: 'checkout', abis: LIVE_DEBUGGER_ABI_BIT },
        },
        {
            description: 'expose the ABI bitmask without a service or debug IDs',
            options: { service: undefined, debugId: false },
            chunk,
            expected: { abis: LIVE_DEBUGGER_ABI_BIT },
        },
        {
            description: 'not expose a debug ID without chunk information',
            options: { service: 'checkout', debugId: true },
            chunk: undefined,
            expected: { service: 'checkout', abis: LIVE_DEBUGGER_ABI_BIT },
        },
        {
            description: 'safely serialize the service',
            options: { service: `checkout"'\\</script>\u2028`, debugId: false },
            chunk,
            expected: { service: `checkout"'\\</script>\u2028`, abis: LIVE_DEBUGGER_ABI_BIT },
        },
    ];

    test.each(cases)('should $description', ({ options, chunk: inputChunk, expected }) => {
        const code = getRuntimeBootstrap(options)(inputChunk);
        const globalScope = runInFreshGlobal(code);

        // Pre-define `$dd1` as an own `undefined` property so engines cache global lookups,
        // and leave `$dc1` un-predeclared.
        expect(LIVE_DEBUGGER_PROBES_GLOBAL in globalScope).toBe(true);
        expect(typeof globalScope[LIVE_DEBUGGER_PROBES_GLOBAL]).toBe('undefined');
        expect(LIVE_DEBUGGER_CATCH_GLOBAL in globalScope).toBe(false);
        // No local variables should leak to globalThis when evaluated outside an IIFE.
        const globalKeys = Object.keys(globalScope).sort();
        const expectedKeys = [BUILD_METADATA_GLOBAL, LIVE_DEBUGGER_PROBES_GLOBAL].sort();
        expect(globalKeys).toEqual(expectedKeys);
        const buildMetadata = readBuildMetadata(globalScope);
        expect(buildMetadata).toEqual(expected);
    });

    test('should be a per-chunk injected value', () => {
        const bootstrap = getRuntimeBootstrap({
            service: undefined,
            debugId: true,
        });

        // The injection plugin only passes chunk info to functions with a single parameter.
        expect(bootstrap).toHaveLength(1);
    });

    test('should keep the build metadata of the first chunk to execute and preserve abis across subsequent chunks', () => {
        const bootstrap = getRuntimeBootstrap({
            service: 'checkout',
            debugId: true,
        });
        const firstChunk = getChunk('first chunk');
        const secondChunk = getChunk('second chunk');
        const firstChunkCode = bootstrap(firstChunk);
        const secondChunkCode = bootstrap(secondChunk);

        const globalScope = runInFreshGlobal(firstChunkCode, secondChunkCode);
        const firstChunkDebugId = getChunkDebugId(firstChunk);

        const buildMetadata = readBuildMetadata(globalScope);
        expect(buildMetadata).toEqual({
            service: 'checkout',
            debugId: firstChunkDebugId,
            abis: LIVE_DEBUGGER_ABI_BIT,
        });
    });

    test('should accumulate bits in abis on mixed-ABI pages', () => {
        const bootstrap = getRuntimeBootstrap({
            service: 'checkout',
            debugId: true,
        });
        const abi2Bit = 2 ** 1;
        const expectedMixedAbis = LIVE_DEBUGGER_ABI_BIT + abi2Bit;
        const code = bootstrap(chunk);

        // ABI 2 chunk ran first, then this ABI 1 chunk runs and ORs its bit in.
        const globalScope = vm.createContext({
            [BUILD_METADATA_GLOBAL]: { service: 'other', debugId: 'abi2-debug-id', abis: abi2Bit },
        });
        runStrict(code, globalScope);
        const buildMetadata = readBuildMetadata(globalScope);
        expect(buildMetadata).toEqual({
            service: 'other',
            debugId: 'abi2-debug-id',
            abis: expectedMixedAbis,
        });
    });

    test('should set abis on a pre-existing __DD_LIVE_DEBUGGER_BUILD__ without abis', () => {
        const bootstrap = getRuntimeBootstrap({
            service: 'new-service',
            debugId: true,
        });
        const code = bootstrap(chunk);
        const globalScope = vm.createContext({
            [BUILD_METADATA_GLOBAL]: { service: 'legacy-service', debugId: 'legacy-debug-id' },
        });
        runStrict(code, globalScope);

        const buildMetadata = readBuildMetadata(globalScope);
        expect(buildMetadata).toEqual({
            service: 'legacy-service',
            debugId: 'legacy-debug-id',
            abis: LIVE_DEBUGGER_ABI_BIT,
        });
    });

    test.each([null, 'invalid', 42])(
        'should recover when __DD_LIVE_DEBUGGER_BUILD__ was set to %p',
        (invalidValue) => {
            const bootstrap = getRuntimeBootstrap({
                service: 'checkout',
                debugId: true,
            });
            const code = bootstrap(chunk);
            const globalScope = vm.createContext({
                [BUILD_METADATA_GLOBAL]: invalidValue,
            });
            runStrict(code, globalScope);

            const buildMetadata = readBuildMetadata(globalScope);
            expect(buildMetadata).toEqual({
                service: 'checkout',
                debugId: chunkDebugId,
                abis: LIVE_DEBUGGER_ABI_BIT,
            });
        },
    );

    test('should not overwrite an active $dd1 registry defined before the chunk runs', () => {
        const bootstrap = getRuntimeBootstrap({
            service: undefined,
            debugId: false,
        });
        const code = bootstrap(chunk);
        const registry = { AaBbCcDdEeF1: () => undefined };
        const globalScope = vm.createContext({ [LIVE_DEBUGGER_PROBES_GLOBAL]: registry });
        runStrict(code, globalScope);

        expect(globalScope[LIVE_DEBUGGER_PROBES_GLOBAL]).toBe(registry);
    });
});
