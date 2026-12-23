// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { buildSync } from 'esbuild';
import path from 'path';
import vm from 'vm';

const helpersSource = path.resolve(__dirname, './privacy-helpers.ts');
const { outputFiles } = buildSync({
    entryPoints: [helpersSource],
    bundle: true,
    write: false,
    format: 'esm',
});
const helpers = outputFiles[0].text;

describe('RUM Privacy helpers', () => {
    test.each([
        { description: 'once', copies: 1 },
        { description: 'several times on the same page', copies: 3 },
    ])('Should keep the queued strings when run $description', ({ copies }) => {
        const page = vm.createContext({});
        // A module that ran before the helpers queued its strings.
        vm.runInContext("globalThis.$DD_A_Q = [['Queued Early']];", page);
        for (let i = 0; i < copies; i++) {
            vm.runInContext(helpers, page);
        }
        vm.runInContext("globalThis.$DD_A_Q.push(['Pushed Later']);", page);

        expect(Array.from(page.$DD_ALLOW)).toEqual(['queued early', 'pushed later']);
    });
});
