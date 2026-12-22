// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { parse } from '@babel/parser';
import type { ParserPlugin } from '@babel/parser';
import { countAnnotatedCalls } from '@dd/tests/_jest/helpers/transformInvariants';
import { originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { transformSync } from 'esbuild';
import { runInNewContext } from 'vm';

import { hashFunctionId } from './functionId';
import { transformCode } from './index';
import type { TransformOptions, TransformResult } from './index';

// The probe lookup that starts the body of the function with this readable ID.
const probeLookup = (readableId: string) => `globalThis.$dd?.${hashFunctionId(readableId)}`;

const BASE_OPTIONS: Omit<TransformOptions, 'code'> = {
    filePath: '/src/utils.ts',
    repositoryRoot: '/',
    honorSkipComments: false,
    functionTypes: undefined,
    namedOnly: false,
    decorators: 'legacy',
    exceptionReplay: false,
    hasUndefinedTopLevelThis: false,
};

describe('transformCode', () => {
    describe('pre-filter', () => {
        it('should skip files with no function syntax', () => {
            const code = 'export const FOO = 42; export type Bar = string;';
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.totalFunctions).toBe(0);
            expect(result.code).toBe(code);
            expect(result.map).toBeUndefined();
        });

        it('should skip files with unsupported imports', () => {
            const code = 'import x from "foo?worker"; function f() { return 1; }';
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedFileCount).toBe(1);
            expect(result.code).toBe(code);
            expect(result.map).toBeUndefined();
        });

        it('should pass pre-filter for files containing only object-literal methods', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const obj = { method() { return 1; } };',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.totalFunctions).toBe(1);
            expect(result.code).toContain('globalThis.$dd?.');
        });

        it('should pass pre-filter for class with no instrumentable methods', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'class Foo { x = 1; }',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.totalFunctions).toBe(0);
            expect(result.skippedFileCount).toBe(0);
            expect(result.code).toBe('class Foo { x = 1; }');
            expect(result.map).toBeUndefined();
        });
    });

    describe('named functions', () => {
        it('should instrument a named function', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { return a + b; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.totalFunctions).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;add'));
            expect(result.code).toContain('$dd_p0?$dd_p0(');
            expect(result.code).toContain('$dd_p0?.$ddt($dd_e)');
            expect(result.map).toBeDefined();
        });

        it('should wrap non-atomic return values with comma expression', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { return a + b; }',
            });

            // The return arg should be wrapped: ($dd_rv0=a + b,$dd_p0?$dd_p0($dd_rv0):$dd_rv0)
            expect(result.code).toContain('($dd_rv0=a + b');
        });

        it('should elide $dd_rv0 for atomic return expressions', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function identity(x) { return x; }',
            });

            expect(result.code).not.toContain('$dd_rv0');
            expect(result.code).toContain('return $dd_p0?$dd_p0(x):x;');
        });

        it('should preserve spacing when an atomic unary return has no space after return', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function invert(x) { return!x; }',
            });

            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('return $dd_p0?$dd_p0(!x):!x;');
        });

        it('should produce valid output for semicolonless final return', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a,b){return a+b}',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('($dd_rv0=a+b');
        });

        it('should produce valid output for semicolonless return with trailing space', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { return a + b }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('($dd_rv0=a + b');
        });

        it('should handle return without argument', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function noop() { return; }',
            });

            expect(result.instrumentedCount).toBe(1);
            // return; should call the optional-chained handle inline without extra braces
            expect(result.code).toContain('return $dd_p0?.();');
        });

        it('should preserve sequence expression semantics in return statements', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { let a = 0; return (a = 2), a + 10; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('return ($dd_rv0=((a = 2), a + 10),');
            expect(runTransformedFunction(result.code)).toBe(12);
        });

        it('should preserve all sequence expression side effects in return statements', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { const log = []; return log.push(1), log.push(2), log.length; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain(
                'return ($dd_rv0=(log.push(1), log.push(2), log.length),',
            );
            expect(runTransformedFunction(result.code)).toBe(2);
        });
    });

    describe('arrow functions', () => {
        it('should instrument arrow expression body', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const double = (x) => x * 2;',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;double'));
            expect(result.code).toContain('return($dd_rv0=x * 2,$dd_p0?$dd_p0($dd_rv0):$dd_rv0)');
        });

        it('should instrument arrow block body', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const fn = (x) => { return x + 1; };',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;fn'));
            expect(result.code).toContain('($dd_rv0=x + 1');
        });

        it('should preserve comma operator semantics in arrow expression body', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const fn = () => (sideEffect(), value);',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain(
                'return($dd_rv0=(sideEffect(), value),$dd_p0?$dd_p0($dd_rv0):$dd_rv0)',
            );
        });

        it('should instrument arrow expression body wrapped in nested parentheses', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const fn = () => ((1));',
            });

            expect(result.instrumentedCount).toBe(1);
            const syntaxError = validateSyntax(result.code, '/src/utils.ts');
            expect(syntaxError).toBeNull();
        });

        it('should instrument arrow object expression body wrapped in nested parentheses', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const fn = () => (({a: 1}));',
            });

            expect(result.instrumentedCount).toBe(1);
            const syntaxError = validateSyntax(result.code, '/src/utils.ts');
            expect(syntaxError).toBeNull();
        });

        it('should not access derived constructor this before super in arrow expression bodies', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: [
                    'class A {}',
                    'class B extends A {',
                    '  constructor(items) {',
                    '    super(items.map((x) => x * 2));',
                    '  }',
                    '}',
                ].join('\n'),
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('constructor(items) {let $dd_t;');
            expect(result.code).toContain('super(items.map((x) => {');
            expect(result.code).toContain('?.([x],$dd_t)');
            expect(result.code).toContain('$dd_p0($dd_rv0,0,$dd_t)');
            expect(result.code).toContain('$dd_p0?.$ddt($dd_e,0,$dd_t)');
            expect(result.code).not.toContain('this');
        });

        it('should handle arrow expression bodies that are super calls', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: [
                    'class A {}',
                    'class B extends A {',
                    '  constructor(args) {',
                    '    const init = () => super(args);',
                    '    init();',
                    '  }',
                    '}',
                ].join('\n'),
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toContain('return($dd_rv0=($dd_t=super(args)),');
            expect(result.code).not.toContain('=> ($dd_t = {');
        });

        it('should keep direct this capture for arrows outside derived constructors', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const double = (x) => x * 2;',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain('?.([x],this)');
            expect(result.code).not.toContain('let $dd_t');
        });

        it('should keep direct this capture for function expressions in derived constructors', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: [
                    'class A {}',
                    'class B extends A {',
                    '  constructor(items) {',
                    '    const double = function(x) { return x * 2; };',
                    '    super(items.map(double));',
                    '  }',
                    '}',
                ].join('\n'),
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
            expect(result.code).toContain('?.([x],this)');
            expect(result.code).not.toContain('let $dd_t');
        });

        it('should omit self for arrows in the parameters of a derived constructor', () => {
            // The alias the body declares is out of scope there.
            const result = transformCode({
                ...BASE_OPTIONS,
                code: [
                    'class A {}',
                    'class B extends A {',
                    '  constructor(compare = (a, b) => a - b) {',
                    '    super();',
                    '    this.compare = compare;',
                    '  }',
                    '}',
                ].join('\n'),
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain('?.([a,b])');
            expect(result.code).not.toContain(',this)');
            expect(result.code).not.toContain('let $dd_t');
        });
    });

    describe('receiver', () => {
        // Entry `$dd?.<id>?.(args?, self?)` and catch `$dc?.<id>?.($dd_e, $dd_pN, args?, self?)`
        // pass the receiver as their final argument, or omit it when top-level ESM `this` is
        // known to be `undefined`.
        const HOOK_CALL_PATTERN =
            /globalThis\.\$(?:dd|dc)\?\.[A-Za-z][A-Za-z0-9_]{11}(?:\?\.)?\(([^)]*)\)/g;
        const getReceivers = (code: string) => {
            const matches = code.matchAll(HOOK_CALL_PATTERN);
            return Array.from(matches, (match) => {
                const isCatch = match[0].startsWith('globalThis.$dc');
                const args: string[] = [];
                if (match[1]) {
                    let depth = 0;
                    let start = 0;
                    for (let i = 0; i < match[1].length; i++) {
                        const ch = match[1][i];
                        if (ch === '{' || ch === '[') {
                            depth++;
                        } else if (ch === '}' || ch === ']') {
                            depth--;
                        } else if (ch === ',' && depth === 0) {
                            args.push(match[1].slice(start, i));
                            start = i + 1;
                        }
                    }
                    args.push(match[1].slice(start));
                }
                // Entry: (args?, self?) -> receiver is arg index 1
                // Catch: ($dd_e, $dd_pN, args?, self?) -> receiver is arg index 3
                const receiverIndex = isCatch ? 3 : 1;
                return args[receiverIndex] ?? 'omitted';
            });
        };
        // Compile the code as esbuild compiles TypeScript. Unlike Babel's parser, it rejects
        // `this` in the body of a TypeScript namespace or enum.
        const compileWithEsbuild = (code: string) => {
            return transformSync(code, {
                loader: 'ts',
                tsconfigRaw: { compilerOptions: { experimentalDecorators: true } },
            });
        };

        const cases = [
            {
                description: 'omit self for an arrow at the top level of an ES module',
                code: 'export const double = (x) => x * 2;',
                hasUndefinedTopLevelThis: true,
                expected: 'omitted',
            },
            {
                description: 'omit self for an arrow in an object at the top level of an ES module',
                code: 'export const actions = { load: async ({ commit }, id) => { if (!id) return; commit(id); } };',
                hasUndefinedTopLevelThis: true,
                expected: 'omitted',
            },
            {
                description: 'omit self for arrows nested in a top-level arrow of an ES module',
                code: 'export const add = (a) => (b) => a + b;',
                hasUndefinedTopLevelThis: true,
                expected: 'omitted',
            },
            {
                description: 'omit self for an arrow in the extends clause of an ES module class',
                code: 'export class C extends mixin((x) => x * 2) {}',
                hasUndefinedTopLevelThis: true,
                expected: 'omitted',
            },
            {
                description: 'omit self for an arrow with a local variable named undefined',
                code: 'export const read = (x) => { const undefined = x; return undefined; };',
                hasUndefinedTopLevelThis: true,
                expected: 'omitted',
            },
            {
                description:
                    'pass this for an arrow at the top level of an ES module in other bundlers',
                code: 'export const double = (x) => x * 2;',
                hasUndefinedTopLevelThis: false,
                expected: 'this',
            },
            {
                description: 'pass this for an arrow at the top level of a script',
                code: 'const double = (x) => x * 2;',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description: 'pass this for a function declaration in an ES module',
                code: 'export function double(x) { return x * 2; }',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description: 'pass this for a function and the arrow in it in an ES module',
                code: 'export function make() { return (x) => x * 2; }',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description:
                    'pass this for a function and the arrow in its parameters in an ES module',
                code: 'export function sort(items, compare = (a, b) => a - b) { return items.sort(compare); }',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description: 'pass this for an object method and the arrow in it in an ES module',
                code: 'export const o = { make() { return (x) => x * 2; } };',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description: 'pass this for an arrow in a class field of an ES module',
                code: 'export class C { handler = (x) => x * 2; }',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description: 'pass this for an arrow in a static block of an ES module',
                code: 'export class C { static { register((x) => x * 2); } }',
                hasUndefinedTopLevelThis: true,
                expected: 'this',
            },
            {
                description:
                    'pass this for an arrow in the parameters of a function in the parameters of a derived constructor',
                code: 'export class B extends A { constructor(make = function (cb = (x) => x) { return cb; }) { super(); } }',
                hasUndefinedTopLevelThis: false,
                expected: 'this',
            },
            {
                description:
                    'pass the this alias for an arrow in a derived constructor of an ES module',
                code: 'export class B extends A { constructor(items) { super(items.map((x) => x * 2)); } }',
                hasUndefinedTopLevelThis: true,
                expected: '$dd_t',
            },
            // esbuild builds, which leave hasUndefinedTopLevelThis off, reject `this` in
            // TypeScript namespace and enum bodies.
            {
                description: 'omit self for an arrow in a TypeScript namespace',
                code: 'export namespace Cursor { export const update = (value: number): void => { render(value); }; }',
                hasUndefinedTopLevelThis: false,
                expected: 'omitted',
            },
            {
                description: 'omit self for an arrow in a namespace with a dotted name',
                code: 'namespace A.B { export const double = (x: number) => x * 2; }',
                hasUndefinedTopLevelThis: false,
                expected: 'omitted',
            },
            {
                description: 'omit self for an arrow in a namespace declared with module',
                code: 'module M { export const double = (x: number) => x * 2; }',
                hasUndefinedTopLevelThis: false,
                expected: 'omitted',
            },
            {
                description: 'omit self for an arrow in an enum member',
                code: 'enum E { A = (() => 1)() }',
                hasUndefinedTopLevelThis: false,
                expected: 'omitted',
            },
            {
                description: 'omit self for an arrow in a member decorator in a namespace',
                code: 'namespace N { export class C { @Type(() => Number) count = 0; } }',
                hasUndefinedTopLevelThis: false,
                expected: 'omitted',
            },
            {
                description: 'omit self for an arrow in a computed member key in a namespace',
                code: "namespace N { export class C { [key(() => 'k')] = 0; } }",
                hasUndefinedTopLevelThis: false,
                expected: 'omitted',
            },
            {
                description: 'pass this for a function in a namespace and the arrow in it',
                code: 'namespace N { export function make() { return (x: number) => x * 2; } }',
                hasUndefinedTopLevelThis: false,
                expected: 'this',
            },
            {
                description: 'pass this for an arrow in a class field in a namespace',
                code: 'namespace N { export class C { handler = (x: number) => x * 2; } }',
                hasUndefinedTopLevelThis: false,
                expected: 'this',
            },
        ];

        test.each(cases)('should $description', ({ code, hasUndefinedTopLevelThis, expected }) => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                exceptionReplay: true,
                hasUndefinedTopLevelThis,
            });
            const hookCalls = result.code.match(HOOK_CALL_PATTERN) ?? [];
            const receivers = getReceivers(result.code);
            const distinctReceivers = new Set(receivers);

            expect(() => compileWithEsbuild(result.code)).not.toThrow();
            expect(result.instrumentedCount).toBeGreaterThan(0);
            expect(receivers).toHaveLength(hookCalls.length);
            expect(distinctReceivers).toEqual(new Set([expected]));
        });

        // A function binds `this` in its body, but not in its key or decorators. It binds it in its
        // parameters too, but esbuild rejects it there in a namespace.
        const functionCases = [
            {
                description: 'a parameter decorator',
                code: 'namespace N { export class C { m(@Inject(() => X) x: X) { return x; } } }',
            },
            {
                description: 'a computed method key',
                code: "namespace N { export const o = { [key(() => 'k')]() { return 1; } }; }",
            },
            {
                description: 'a default parameter value',
                code: 'namespace N { export function sort(items: number[], compare = (a: number, b: number) => a - b) { return items.sort(compare); } }',
            },
        ];

        test.each(functionCases)(
            'should omit self for an arrow in $description in a namespace, and pass this for the function',
            ({ code }) => {
                const result = transformCode({ ...BASE_OPTIONS, code });
                const receivers = getReceivers(result.code);

                expect(() => compileWithEsbuild(result.code)).not.toThrow();
                expect(receivers).toEqual(['omitted', 'this']);
            },
        );
    });

    describe('nested functions', () => {
        const nestedSyntaxCases = [
            {
                description: 'nested function declarations',
                code: 'function outer(a) { function inner(b) { return b; } return inner(a); }',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'arrow returning named function expression',
                code: 'const make = (dep) => function named() { return dep; };',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'arrow returning named function expression',
                code: 'const make = (dep) => function named() { return dep; };',
                namedOnly: true,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'exported arrow returning function expression with inner declaration',
                code: 'export const remarkSymbol = (o) => function remarkSymbolPlugin() { const d = o; function add(){ d; } add(); };',
                namedOnly: false,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'exported arrow returning function expression with inner declaration',
                code: 'export const remarkSymbol = (o) => function remarkSymbolPlugin() { const d = o; function add(){ d; } add(); };',
                namedOnly: true,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'triple-nested function expression callback',
                code: 'const build = (n) => function useThing() { return cb(function record(){ size(n); }, []); };',
                namedOnly: false,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'triple-nested function expression callback',
                code: 'const build = (n) => function useThing() { return cb(function record(){ size(n); }, []); };',
                namedOnly: true,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'nested arrow expression bodies',
                code: 'const f = (x) => (y) => x + y;',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'curried arrow expression body with anonymous inner arrow skipped',
                code: 'const f = (a) => (b) => a + b;',
                namedOnly: true,
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 2,
            },
            {
                description: 'block-body arrow returning an expression-body arrow',
                code: 'export const make = (cond) => { return () => cond ? a() : b(); };',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'function declaration returning an expression-body arrow',
                code: 'export function build(x) { const y = x + 1; return () => y > 0 ? pos(y) : neg(y); }',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'block-body arrow returning an expression-body arrow with JSX mapping',
                code: 'type Row = { id: string }; export const C = (rows: Row[]) => { const n = rows.length; return () => rows.map((r) => <li key={r.id}>{n}</li>); };',
                namedOnly: false,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'block-body arrow returning a block-body arrow',
                code: 'export const make = (cond) => { return () => { return cond ? a() : b(); }; };',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'parenthesized inner arrow abutting the closing paren',
                code: 'const f = (a) => ((b) => a + b);',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'parenthesized inner arrow abutting the closing paren (namedOnly)',
                code: 'const f = (a) => ((b) => a + b);',
                namedOnly: true,
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 2,
            },
            {
                description: 'double-parenthesized inner arrow',
                code: 'const f = (a) => (((b) => a + b));',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'nested parenthesized curried arrows',
                code: 'const f = (a) => ((b) => ((c) => a + b + c));',
                namedOnly: false,
                expectedInstrumentedCount: 3,
                expectedTotalFunctions: 3,
            },
            {
                description: 'parenthesized inner arrow returning JSX',
                code: 'const f = (a) => ((b) => <li>{a}{b}</li>);',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'parenthesized inner arrow returning a parenthesized object',
                code: 'const f = (a) => ((b) => ({ sum: a + b }));',
                namedOnly: false,
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
        ];

        // Some cases have JSX, which only parses in a TSX file among TypeScript files.
        test.each(nestedSyntaxCases)(
            'should produce valid output for $description with namedOnly $namedOnly',
            ({ code, namedOnly, expectedInstrumentedCount, expectedTotalFunctions }) => {
                const result = transformCode({
                    ...BASE_OPTIONS,
                    code,
                    filePath: '/src/component.tsx',
                    namedOnly,
                });

                const syntaxError = validateSyntax(result.code, '/src/component.tsx');
                const probeMatches = result.code.match(/globalThis\.\$dd\?\./g);
                expect(syntaxError).toBeNull();
                expect(result.instrumentedCount).toBe(expectedInstrumentedCount);
                expect(result.totalFunctions).toBe(expectedTotalFunctions);
                expect(probeMatches?.length).toBe(expectedInstrumentedCount);
                expect(result.code).toContain('$dd_p0?');
                expect(result.code).toContain('catch($dd_e)');
            },
        );
    });

    describe('parenthesized arrow bodies with comments', () => {
        // The wrapper-paren scanner must skip comments; a stray paren inside a
        // comment must not be mistaken for a wrapping paren, otherwise removal
        // misaligns and produces invalid JavaScript.
        const commentCases = [
            'const f = () => (/* ( */ x);',
            'const f = () => (x /* ) */);',
            'const f = () => (/* ( */ (x));',
            'const f = () => ((x) /* ) */);',
            'const f = () => (\n  // returns (something)\n  value\n);',
            'const f = () => (/* le(ading */ (y) /* trai)ling */);',
            // A regex/division `/` inside the body must not be treated as a
            // comment start by the wrapper-paren scanner.
            'const f = () => (/[)(]/);',
            'const f = () => (/[)(]/g.test(x) ? a : b);',
        ];

        test.each(commentCases.map((code) => ({ code })))(
            'should produce valid output for $code',
            ({ code }) => {
                const result = transformCode({ ...BASE_OPTIONS, code });

                expect(result.instrumentedCount).toBe(1);
                expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
                expect(result.code).toContain('$dd_p0?');
                expect(result.code).toContain('catch($dd_e)');
            },
        );
    });

    describe('annotation comments', () => {
        // Bundlers only honor a PURE annotation directly in front of a call or `new`,
        // or in front of the parens around one.
        const annotationCases = [
            {
                description: 'a returned call',
                code: 'function f() { return /* @__PURE__ */ make(1); }',
            },
            {
                description: 'a returned call on its own line',
                code: 'function f() {\n  return (\n    /* @__PURE__ */ make(1)\n  );\n}',
            },
            {
                description: 'an arrow expression body',
                code: 'const f = () => /* @__PURE__ */ make(1);',
            },
            {
                description: 'a parenthesized arrow expression body',
                code: 'const f = () => (/* @__PURE__ */ make(1));',
            },
            {
                description: 'a new expression annotated with #__PURE__',
                code: 'const f = () => /*#__PURE__*/ new Make(1);',
            },
            {
                description: 'a returned call annotated in front of its parens',
                code: 'function f() { return /* @__PURE__ */ (make(1)); }',
            },
            {
                description: 'an arrow expression body annotated in front of its parens',
                code: 'const f = () => /* @__PURE__ */ ((make(1)));',
            },
        ];

        test.each(annotationCases)('should keep the annotation on $description', ({ code }) => {
            const result = transformCode({ ...BASE_OPTIONS, code });

            expect(result.instrumentedCount).toBe(1);
            expect(countAnnotatedCalls(code)).toBe(1);
            expect(countAnnotatedCalls(result.code)).toBe(1);
        });

        // The parens move into the assignment with the comment, so it still holds the
        // value of the whole sequence instead of its first element.
        it('should wrap a comment in front of returned parens together with them', () => {
            const code = 'function f() { const x = 1; return /* note */ (x + 1, x + 2); }';
            const result = transformCode({ ...BASE_OPTIONS, code });

            expect(result.code).toContain('return ($dd_rv0=(/* note */ (x + 1, x + 2)),');
            expect(runTransformedFunction(result.code)).toBe(3);
        });
    });

    describe('async functions', () => {
        const asyncCases = [
            {
                description: 'async function declaration with await',
                code: 'async function f(a) { return await g(a); }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async arrow expression body',
                code: 'const f = async (a) => await g(a);',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async arrow with unparenthesized param',
                code: 'const f = async a => a;',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async arrow block body',
                code: 'const f = async (a) => { return await g(a); };',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async arrow with parenthesized object body',
                code: 'const f = async (a) => ({ v: await g(a) });',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async object method',
                code: 'const o = { async m(a) { return await g(a); } };',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'async class method',
                code: 'class C { async m(a) { return await g(a); } }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'curried async arrow with parenthesized inner arrow',
                code: 'const f = async (a) => ((b) => a + b);',
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
        ];

        test.each(asyncCases)(
            'should produce valid output for $description',
            ({ code, expectedInstrumentedCount, expectedTotalFunctions }) => {
                const result = transformCode({ ...BASE_OPTIONS, code });

                expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
                expect(result.instrumentedCount).toBe(expectedInstrumentedCount);
                expect(result.totalFunctions).toBe(expectedTotalFunctions);
                expect(result.code).toContain('globalThis.$dd?.');
                expect(result.code).toContain('catch($dd_e)');
            },
        );
    });

    describe('accessors and static members', () => {
        const accessorCases = [
            {
                description: 'class getter',
                code: 'class C { get x() { return this._x; } }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'class setter',
                code: 'class C { set x(v) { this._x = v; } }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'object getter and setter',
                code: 'const o = { get x() { return 1; }, set x(v) { this._x = v; } };',
                expectedInstrumentedCount: 2,
                expectedTotalFunctions: 2,
            },
            {
                description: 'static method',
                code: 'class C { static m(a) { return a; } }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
            {
                description: 'static block alongside a method',
                code: 'class C { static { init(); } m() { return 1; } }',
                expectedInstrumentedCount: 1,
                expectedTotalFunctions: 1,
            },
        ];

        test.each(accessorCases)(
            'should produce valid output for $description',
            ({ code, expectedInstrumentedCount, expectedTotalFunctions }) => {
                const result = transformCode({ ...BASE_OPTIONS, code });

                expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
                expect(result.instrumentedCount).toBe(expectedInstrumentedCount);
                expect(result.totalFunctions).toBe(expectedTotalFunctions);
                expect(result.code).toContain('catch($dd_e)');
            },
        );
    });

    describe('decorators', () => {
        const LEGACY_PLUGINS: ParserPlugin[] = ['jsx', 'typescript', 'decorators-legacy'];
        const MODERN_PLUGINS: ParserPlugin[] = [
            'jsx',
            'typescript',
            'decorators',
            'decoratorAutoAccessors',
        ];

        function parseError(code: string, plugins: ParserPlugin[]): string | null {
            try {
                parse(code, {
                    sourceType: 'unambiguous',
                    plugins,
                    sourceFilename: '/src/utils.ts',
                });
                return null;
            } catch (e: unknown) {
                return e instanceof Error ? e.message : String(e);
            }
        }

        // TypeScript `experimentalDecorators` style, including parameter decorators.
        const LEGACY_DECORATED = [
            '@Component({ selector: "app" })',
            'export class AppComponent {',
            '  @Input() title = "";',
            '  constructor(@Inject(TOKEN) private svc: Svc) {}',
            '  @HostListener("click")',
            '  onClick() { return this.title; }',
            '}',
        ].join('\n');

        // TC39 Stage 3 style, including an `accessor` auto-accessor field.
        const MODERN_DECORATED = [
            'class Counter {',
            '  @logged accessor count = 0;',
            '  @logged increment() { return (this.count += 1); }',
            '}',
        ].join('\n');

        it('parses and instruments legacy decorators by default', () => {
            const result = transformCode({ ...BASE_OPTIONS, code: LEGACY_DECORATED });

            expect(result.instrumentedCount).toBeGreaterThanOrEqual(1);
            expect(parseError(result.code, LEGACY_PLUGINS)).toBeNull();
            expect(result.code).toContain('globalThis.$dd?.');
            expect(result.code).toContain('catch($dd_e)');
        });

        it('parses and instruments modern decorators when decorators is "modern"', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: MODERN_DECORATED,
                decorators: 'modern',
            });

            expect(result.instrumentedCount).toBeGreaterThanOrEqual(1);
            expect(parseError(result.code, MODERN_PLUGINS)).toBeNull();
            expect(result.code).toContain('globalThis.$dd?.');
            expect(result.code).toContain('catch($dd_e)');
        });

        it('cannot parse legacy parameter decorators under modern mode', () => {
            // Documents why the option exists: the two decorator grammars are
            // mutually exclusive. A file the plugin can't parse throws here and
            // is caught (and skipped) one level up in the plugin handler.
            expect(() =>
                transformCode({ ...BASE_OPTIONS, code: LEGACY_DECORATED, decorators: 'modern' }),
            ).toThrow();
        });
    });

    describe('skipping', () => {
        it('should skip generators', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function* gen() { yield 1; }',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedUnsupportedCount).toBe(1);
        });

        it('should skip constructors', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'class Foo { constructor() { this.x = 1; } method() { return this.x; } }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
        });

        // The probe guard reads `globalThis.$dd`, which these bindings would shadow.
        const globalThisBindingCases = [
            {
                description: 'a globalThis parameter',
                code: 'function f(globalThis) { return 1; }',
            },
            {
                description: 'a globalThis variable in its own body',
                code: 'function f() { const globalThis = {}; return 1; }',
            },
            {
                description: 'a module-level globalThis variable',
                code: 'function f() { return 1; } var globalThis = {};',
            },
            {
                description: 'an imported globalThis',
                code: 'import globalThis from "./global"; export function f() { return 1; }',
            },
            {
                description: 'a class named globalThis',
                code: 'class globalThis { m() { return 1; } }',
            },
        ];

        test.each(globalThisBindingCases)(
            'should skip functions that see $description',
            ({ code }) => {
                const result = transformCode({ ...BASE_OPTIONS, code });

                expect(result.instrumentedCount).toBe(0);
                expect(result.skippedUnsupportedCount).toBe(1);
                expect(result.code).toBe(code);
            },
        );

        it('should instrument functions that a globalThis binding does not reach', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(globalThis) { return 1; } function g() { { const globalThis = {}; } return 2; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;g'));
        });

        it('should return original code when nothing instrumented', () => {
            const code = 'function* gen() { yield 1; }';
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
            });

            expect(result.code).toBe(code);
            expect(result.map).toBeUndefined();
        });
    });

    describe('try-catch wrapping', () => {
        it('should wrap function body in try-catch', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { return 1; }',
            });

            expect(result.code).toContain('try{');
            expect(result.code).toContain('catch($dd_e)');
            expect(result.code).toContain(',$dd_e}');
        });
    });

    describe('missing runtime', () => {
        const code = 'function add(a, b) { return a + b; }\nresult = add(1, 2);';

        it('should run where $dd is not defined', () => {
            const result = transformCode({ ...BASE_OPTIONS, code });
            // A fresh global scope without the chunk bootstrap, like an iframe or a worker.
            const context: { result?: number } = {};

            expect(result.instrumentedCount).toBe(1);
            runInNewContext(result.code, context);
            expect(context.result).toBe(3);
        });

        it('should call $dd.<id> when it is defined', () => {
            const result = transformCode({ ...BASE_OPTIONS, code });
            const functionIds: string[] = [];
            const context = {
                result: undefined,
                $dd: new global.Proxy(
                    {},
                    {
                        get: (_, prop) => {
                            if (typeof prop === 'string') {
                                functionIds.push(prop);
                            }
                            return undefined;
                        },
                    },
                ),
            };

            runInNewContext(result.code, context);
            expect(context.result).toBe(3);
            expect(functionIds).toEqual([hashFunctionId('src/utils.ts;add')]);
        });

        it('should not add any string literals', () => {
            // Function IDs are valid JS identifiers, so RUM privacy needs no exclusion rules.
            const result = transformCode({ ...BASE_OPTIONS, code });

            expect(collectStringLiterals(result.code)).toEqual([]);
        });
    });

    describe('directive preservation', () => {
        it('should insert preamble after "use strict" directive', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { "use strict"; return 1; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toMatch(/"use strict";\s*\nlet \$dd_p0/);
        });

        it('should preserve multiple directives', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: `function f() { "use strict"; "use asm"; return 1; }`,
            });

            expect(result.instrumentedCount).toBe(1);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            expect(result.code).toMatch(/"use asm";\s*\nlet \$dd_p0/);
        });

        it('should not affect functions without directives', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { return 1; }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toMatch(/\{\s*let \$dd_p0/);
        });
    });

    describe('local variable capture', () => {
        it('should inline positional args and local captures', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(a, b) { const c = 1; return a + b + c; }',
            });

            expect(result.code).toContain('?.([a,b],this)');
            expect(result.code).toContain('$dd_p0($dd_rv0,[c])');
            expect(result.functionVariables[hashFunctionId('src/utils.ts;f')]).toEqual({
                params: ['a', 'b'],
                locals: ['c'],
            });
        });

        it('should omit local captures when there are no locals', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(a, b) { return a + b; }',
            });

            expect(result.code).toContain('?.([a,b],this)');
            expect(result.code).toContain('$dd_p0($dd_rv0)');
            expect(result.functionVariables[hashFunctionId('src/utils.ts;f')]).toEqual({
                params: ['a', 'b'],
                locals: [],
            });
        });

        it('should emit explicit empty arrays in functionVariables for zero-variable functions', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function noop() { return 1; }',
            });

            expect(result.functionVariables[hashFunctionId('src/utils.ts;noop')]).toEqual({
                params: [],
                locals: [],
            });
        });

        it('should flatten destructured and rest parameters in declaration order across args and functionVariables', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f({ a, b: renamed }, [c, ...rest], ...tail) { const out = a; return out; }',
            });

            expect(result.code).toContain('?.([a,renamed,c,rest,tail],this)');
            expect(result.functionVariables[hashFunctionId('src/utils.ts;f')]).toEqual({
                params: ['a', 'renamed', 'c', 'rest', 'tail'],
                locals: ['out'],
            });
        });

        it('should merge only reassigned parameters into the exit frame and throw args', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(a, b) { const c = 1; a += c; return a + b; }',
            });

            expect(result.code).toContain('$dd_p0($dd_rv0,[c,a])');
            expect(result.code).toContain('$dd_p0?.$ddt($dd_e,[a])');
        });

        it('should use sparse array elisions for out-of-scope locals and unchanged parameters', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: [
                    'function f(a, b) {',
                    '  if (a < 0) { b = 0; return b; }',
                    '  let x = 1;',
                    '  const y = 2;',
                    '  if (a === 0) { return y; let x = 3; }',
                    '  b = x + y;',
                    '  return b;',
                    '}',
                ].join('\n'),
            });

            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
            // Before x & y, only param index 1 (`b`) reassigned -> [,,,b] (2 locals + param 0 elided)
            expect(result.code).toContain('$dd_p0(b,[,,,b])');
            // Inside nested block where `x` is in TDZ, `y` is in scope, `b` reassigned -> [,y,,b]
            expect(result.code).toContain('$dd_p0(y,[,y,,b])');
            // Final return with both locals + reassigned `b` -> [x,y,,b]
            expect(result.code).toContain('$dd_p0(b,[x,y,,b])');
            // Throw args with only param index 1 (`b`) reassigned -> [,b]
            expect(result.code).toContain('$dd_p0?.$ddt($dd_e,[,b])');
            expect(result.functionVariables[hashFunctionId('src/utils.ts;f')]).toEqual({
                params: ['a', 'b'],
                locals: ['x', 'y'],
            });
        });

        const typeScriptTargetCases = [
            { description: 'a non-null assertion', code: 'a! = 2;', expected: true },
            { description: 'a type assertion', code: '(a as number) = 2;', expected: true },
            {
                description: 'an angle-bracket type assertion',
                code: '(<number>a) = 2;',
                expected: true,
            },
            {
                description: 'a satisfies expression',
                code: '(a satisfies number) = 2;',
                expected: true,
            },
            { description: 'an update', code: 'a!++;', expected: true },
            { description: 'an array pattern', code: '[a!] = [2];', expected: true },
            { description: 'an object pattern', code: '({ x: a! } = { x: 2 });', expected: true },
            {
                description: 'a default value in a pattern',
                code: '[(a as number) = 2] = [];',
                expected: true,
            },
            { description: 'a rest element', code: '[...(a as any)] = [2];', expected: true },
            { description: 'a for-of loop', code: 'for ((a as any) of [2]) {}', expected: true },
            {
                description: 'only a read',
                code: 'use(a!, a as number, { x: a! });',
                expected: false,
            },
        ];

        test.each(typeScriptTargetCases)(
            'should detect reassignments through $description',
            ({ code, expected }) => {
                const result = transformCode({
                    ...BASE_OPTIONS,
                    code: `function f(a?: any) { ${code} return a; }`,
                });

                expect(result.code.includes('$dd_p0(a,[a])')).toBe(expected);
            },
        );

        it('should omit both helpers when there are no params and no locals', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { return 1; }',
            });

            expect(result.code).not.toMatch(/\$dd_e\d+/);
        });
    });

    describe('control flow', () => {
        it('should wrap returns in if/else branches', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(x) { if (x > 0) { return 1; } else { return -1; } }',
            });

            expect(result.instrumentedCount).toBe(1);
            const returnMatches = result.code.match(/\$dd_p0\?\$dd_p0\(/g);
            expect(returnMatches?.length).toBe(2);
            expect(result.code).not.toContain('$dd_rv0');
        });

        it('should wrap returns in switch cases', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(x) { switch(x) { case 1: return "one"; case 2: return "two"; default: return "other"; } }',
            });

            expect(result.instrumentedCount).toBe(1);
            const returnMatches = result.code.match(/\$dd_rv\d+=/g);
            expect(returnMatches?.length).toBe(3);
        });

        it('should wrap returns in try/catch/finally', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { try { return 1; } catch(e) { return 2; } finally { /* cleanup */ } }',
            });

            expect(result.instrumentedCount).toBe(1);
            const returnMatches = result.code.match(/\$dd_p0\?\$dd_p0\(/g);
            expect(returnMatches?.length).toBe(2);
            expect(result.code).not.toContain('$dd_rv0');
        });

        it('should wrap returns inside with statements', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(obj) { with (obj) { return x; } }',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain('return $dd_p0?$dd_p0(x):x;');
        });

        // Each `run` exits early when `skip` is true, so `f` logs `ran` only for the
        // second call. An unconditional return would leave the log empty.
        const braceLessReturnCases = [
            {
                description: 'an if statement',
                body: "if (skip) return; log.push('ran');",
            },
            {
                description: 'an else branch',
                body: "if (!skip) log.push('ran'); else return; log.push('after');",
                expected: 'ran,after',
            },
            {
                description: 'a nested if statement',
                body: "if (log) if (skip) return; log.push('ran');",
            },
            {
                description: 'a while loop',
                body: "while (skip) return; log.push('ran');",
            },
            {
                description: 'a for loop',
                body: "for (; skip; ) return; log.push('ran');",
            },
            {
                description: 'an if statement without a semicolon before the closing brace',
                body: "log.push(skip ? 'skip' : 'ran'); if (skip) return",
                expected: 'skip,ran',
            },
        ];

        test.each(braceLessReturnCases)(
            'should keep a bare return conditional in $description',
            ({ body, expected = 'ran' }) => {
                const code = [
                    'function f() {',
                    '  const log = [];',
                    '  run(true);',
                    '  run(false);',
                    "  return log.join(',');",
                    `  function run(skip) {${body}}`,
                    '}',
                ].join('\n');
                const result = transformCode({ ...BASE_OPTIONS, code });

                expect(result.instrumentedCount).toBe(2);
                expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
                expect(runTransformedFunction(code)).toBe(expected);
                expect(runTransformedFunction(result.code)).toBe(expected);
            },
        );
    });

    describe('source maps', () => {
        it('should generate a source map when code is instrumented', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { return a + b; }',
            });

            expect(result.map).toBeDefined();
            expect(result.map?.sources).toContain('/src/utils.ts');
        });

        it('should map the injected entry call back to the original function line', () => {
            // Even though the preamble lands on its own generated lines (not on
            // the function declaration line) the source map must resolve every
            // injected line back to the function it wraps. Magic-string
            // populates each injected line with a segment via `s.update()`;
            // before that, purely-injected lines had no segments at all and
            // resolved to `null`.
            const code = [
                "import { isDefined } from '@lib/type-guards';",
                '',
                'function getDebuggerServicesStatus(isLoadingCritical) {',
                "    return isLoadingCritical ? 'loading' : 'completed';",
                '}',
            ].join('\n');
            const result = transformCode({ ...BASE_OPTIONS, code });

            expect(result.map).toBeDefined();
            const lines = result.code.split('\n');
            const entryLineIndex = lines.findIndex((line) => line.includes('globalThis.$dd?.'));
            expect(entryLineIndex).toBeGreaterThan(-1);

            const traceMap = new TraceMap(JSON.parse(result.map!.toString()));
            const entryColumn = lines[entryLineIndex].indexOf('globalThis.$dd?.');
            const original = originalPositionFor(traceMap, {
                line: entryLineIndex + 1,
                column: entryColumn,
            });

            // Original function declaration is on line 3 (1-indexed) of the
            // source. Mapping any column on the entry-call line back through
            // the source map must land on that line, regardless of the column.
            expect(original.line).toBe(3);
        });
    });

    describe('functionTypes filtering', () => {
        const mixedCode = [
            'function decl() { return 1; }',
            'const expr = function() { return 2; };',
            'const arrow = () => 3;',
            'const obj = { method() { return 4; } };',
            'class Foo { classMethod() { return 5; } }',
        ].join('\n');

        it('should instrument all function types when functionTypes is undefined', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
            });

            expect(result.instrumentedCount).toBe(5);
            expect(result.totalFunctions).toBe(5);
        });

        it('should instrument only function declarations', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['functionDeclaration'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;decl'));
        });

        it('should instrument only arrow functions', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['arrowFunction'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;arrow'));
        });

        it('should instrument only function expressions', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['functionExpression'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;expr'));
        });

        it('should instrument only object methods', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['objectMethod'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;method'));
        });

        it('should instrument only class methods', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['classMethod'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;Foo.classMethod'));
        });

        it('should instrument only class private methods', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'class Foo { #secret() { return 42; } pub() { return 1; } }',
                functionTypes: ['classPrivateMethod'],
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;Foo.#secret'));
        });

        it('should instrument multiple selected types', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                functionTypes: ['arrowFunction', 'classMethod', 'functionDeclaration'],
            });

            expect(result.instrumentedCount).toBe(3);
            expect(result.code).toContain(probeLookup('src/utils.ts;decl'));
            expect(result.code).toContain(probeLookup('src/utils.ts;arrow'));
            expect(result.code).toContain(probeLookup('src/utils.ts;Foo.classMethod'));
        });

        it('should return original code when no functions match the filter', () => {
            const code = 'const arrow = () => 1;';
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                functionTypes: ['classMethod'],
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.code).toBe(code);
            expect(result.map).toBeUndefined();
        });
    });

    describe('namedOnly filtering', () => {
        it('should skip anonymous functions when namedOnly is true', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: '[1, 2].map((x) => x * 2);',
                namedOnly: true,
            });

            expect(result.instrumentedCount).toBe(0);
        });

        it('should instrument named functions when namedOnly is true', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const double = (x) => x * 2;',
                namedOnly: true,
            });

            expect(result.instrumentedCount).toBe(1);
        });

        it('should instrument all functions when namedOnly is false', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: '[1, 2].map((x) => x * 2); const fn = () => 1;',
                namedOnly: false,
            });

            expect(result.instrumentedCount).toBe(2);
        });

        it('should combine namedOnly with functionTypes', () => {
            const code = [
                'const named = () => 1;',
                '[].map(() => 2);',
                'function decl() { return 3; }',
            ].join('\n');

            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                functionTypes: ['arrowFunction'],
                namedOnly: true,
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;named'));
        });
    });

    describe('minFunctionSize filtering', () => {
        it('should instrument all functions when minFunctionSize is 0 (default)', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const noop = () => {}; const id = (x) => x;',
                minFunctionSize: 0,
            });

            expect(result.instrumentedCount).toBe(2);
            expect(result.skippedUnsupportedCount).toBe(0);
        });

        it('should skip empty functions when minFunctionSize is 1', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function empty() {} const one = () => 1;',
                minFunctionSize: 1,
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;one'));
            expect(result.code).not.toContain(probeLookup('src/utils.ts;empty'));
        });

        it('should apply the exact own AST node threshold to expression and block bodies', () => {
            // `x => x + 1` has 3 body nodes: BinaryExpression, Identifier(x), NumericLiteral(1).
            // `function add(x) { return x + 1; }` has 4 body nodes (+ ReturnStatement).
            const code = 'const expr = (x) => x + 1;\nfunction block(x) { return x + 1; }';

            const at3 = transformCode({ ...BASE_OPTIONS, code, minFunctionSize: 3 });
            expect(at3.instrumentedCount).toBe(2);

            const at4 = transformCode({ ...BASE_OPTIONS, code, minFunctionSize: 4 });
            expect(at4.instrumentedCount).toBe(1);
            expect(at4.skippedUnsupportedCount).toBe(1);
            expect(at4.code).toContain(probeLookup('src/utils.ts;block'));
            expect(at4.code).not.toContain(probeLookup('src/utils.ts;expr'));

            const at5 = transformCode({ ...BASE_OPTIONS, code, minFunctionSize: 5 });
            expect(at5.instrumentedCount).toBe(0);
            expect(at5.skippedUnsupportedCount).toBe(2);
        });

        it('should not count nested function bodies toward the enclosing function size', () => {
            const code = [
                'function makeHandler() {',
                '    return (a, b) => {',
                '        const sum = a + b;',
                '        const doubled = sum * 2;',
                '        return doubled + 1;',
                '    };',
                '}',
            ].join('\n');

            // Outer `makeHandler` has only 2 own body nodes (ReturnStatement + ArrowFunctionExpression),
            // while the inner arrow has >10 own nodes.
            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                minFunctionSize: 10,
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedUnsupportedCount).toBe(1);
            expect(result.code).not.toContain(probeLookup('src/utils.ts;makeHandler'));
            expect(result.code).toContain(probeLookup('src/utils.ts;makeHandler/<anonymous>'));
        });

        it('should ignore TypeScript type annotations and unwrap type assertions when counting', () => {
            const code = [
                'const getName = (user: { id: string; profile: { displayName: string } }): string =>',
                '    (user.profile.displayName as string)! satisfies string;',
            ].join('\n');

            // Runtime body is `user.profile.displayName`: 2 MemberExpressions + 3 Identifiers = 5 nodes.
            const at5 = transformCode({ ...BASE_OPTIONS, code, minFunctionSize: 5 });
            expect(at5.instrumentedCount).toBe(1);

            const at6 = transformCode({ ...BASE_OPTIONS, code, minFunctionSize: 6 });
            expect(at6.instrumentedCount).toBe(0);
            expect(at6.skippedUnsupportedCount).toBe(1);
        });

        it('should count runtime TypeScript enums and namespaces while skipping ambient declarations', () => {
            const code = [
                'function withEnum() { enum State { A = compute(), B = other() } }',
                'function withNamespace() { namespace Box { export const value = 1 + 2; } }',
                'function withAmbientOnly() { declare enum Phantom { A = 1 } type Alias = string; }',
            ].join('\n');

            // Threshold > 1 ensures enum members / initializers and namespace block statements are
            // actually traversed, not just the outer TSEnumDeclaration / TSModuleDeclaration node.
            const result = transformCode({ ...BASE_OPTIONS, code, minFunctionSize: 6 });
            expect(result.instrumentedCount).toBe(2);
            expect(result.skippedUnsupportedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;withEnum'));
            expect(result.code).toContain(probeLookup('src/utils.ts;withNamespace'));
            expect(result.code).not.toContain(probeLookup('src/utils.ts;withAmbientOnly'));

            const ambientAt1 = transformCode({
                ...BASE_OPTIONS,
                code: 'function withAmbientOnly() { declare enum Phantom { A = 1 } type Alias = string; }',
                minFunctionSize: 1,
            });
            expect(ambientAt1.instrumentedCount).toBe(0);
            expect(ambientAt1.skippedUnsupportedCount).toBe(1);
        });

        it('should preserve duplicate function ID suffixes when earlier functions are skipped', () => {
            const code = [
                'if (a) { function f() { return 1; } }',
                'if (b) { function f(x) { const y = x + 1; const z = y * 2; return z; } }',
            ].join('\n');

            const baseline = transformCode({ ...BASE_OPTIONS, code, minFunctionSize: 0 });
            const filtered = transformCode({ ...BASE_OPTIONS, code, minFunctionSize: 10 });

            expect(Object.values(baseline.readableIds)).toEqual([
                'src/utils.ts;f',
                'src/utils.ts;f#1',
            ]);
            expect(Object.values(filtered.readableIds)).toEqual(['src/utils.ts;f#1']);
        });

        it('should record small skipped functions in uninstrumentedFunctions when collectSymbols is enabled', () => {
            const code = [
                'function tiny(x) { return x + 1; }',
                'function big(items) {',
                '  const mapped = items.map((item) => item * 2);',
                '  const sum = mapped.reduce((acc, value) => acc + value, 0);',
                '  return sum + mapped.length;',
                '}',
            ].join('\n');

            const collected = transformCode({
                ...BASE_OPTIONS,
                code,
                minFunctionSize: 10,
                collectSymbols: true,
            });

            expect(collected.instrumentedCount).toBe(1);
            expect(Object.values(collected.readableIds)).toEqual(['src/utils.ts;big']);
            expect(collected.uninstrumentedFunctions).toEqual([
                {
                    readableId: 'src/utils.ts;tiny',
                    start: { line: 1, column: 17 },
                    end: { line: 1, column: 33 },
                    parentReadableId: undefined,
                },
                {
                    readableId: 'src/utils.ts;big/<anonymous>',
                    start: { line: 3, column: 37 },
                    end: { line: 3, column: 44 },
                    parentReadableId: 'src/utils.ts;big',
                },
                {
                    readableId: 'src/utils.ts;big/<anonymous>#1',
                    start: { line: 4, column: 44 },
                    end: { line: 4, column: 54 },
                    parentReadableId: 'src/utils.ts;big',
                },
            ]);

            const uncollected = transformCode({
                ...BASE_OPTIONS,
                code,
                minFunctionSize: 10,
                collectSymbols: false,
            });
            expect(uncollected.instrumentedCount).toBe(1);
            expect(uncollected.uninstrumentedFunctions).toEqual([]);
        });
    });

    describe('exportedOnly filtering', () => {
        it('should instrument only exported functions at depth 0 without traversing deeper', () => {
            const code = [
                'export function direct(x) {',
                '    const inner = () => helper(x);',
                '    return inner();',
                '}',
                'export const arrow = (a) => a + 1;',
                'export default function fallback() { return 0; }',
                'function separated() { return 1; }',
                'export { separated as renamed };',
                'const impl = () => 2;',
                'const alias = impl;',
                'export { alias };',
                'let assigned;',
                'assigned = () => 3;',
                'export { assigned };',
                'function helper(n) { return n * 2; }',
                'const unused = () => 99;',
            ].join('\n');

            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                exportedOnlyDepth: 0,
            });

            expect(Object.values(result.readableIds)).toEqual([
                'src/utils.ts;direct',
                'src/utils.ts;arrow',
                'src/utils.ts;fallback',
                'src/utils.ts;separated',
                'src/utils.ts;impl',
                'src/utils.ts;assigned',
            ]);
            expect(result.instrumentedCount).toBe(6);
            expect(result.code).not.toContain(probeLookup('src/utils.ts;direct/inner'));
            expect(result.code).not.toContain(probeLookup('src/utils.ts;helper'));
            expect(result.code).not.toContain(probeLookup('src/utils.ts;unused'));
        });

        it('should skip files with no exports or only non-function exports', () => {
            const noExports = transformCode({
                ...BASE_OPTIONS,
                code: 'function helper() { return 1; } const fn = () => 2;',
                exportedOnlyDepth: 0,
            });
            expect(noExports.instrumentedCount).toBe(0);
            expect(noExports.code).not.toContain('globalThis.$dd');

            const nonFnExports = transformCode({
                ...BASE_OPTIONS,
                code: [
                    'export type User = { id: string };',
                    'export const VERSION = "1.0.0";',
                    'export { other } from "./other";',
                    'function helper() { return 1; }',
                ].join('\n'),
                exportedOnlyDepth: 2,
            });
            expect(nonFnExports.instrumentedCount).toBe(0);
            expect(nonFnExports.code).not.toContain('globalThis.$dd');
        });

        it('should unwrap HOF-wrapped exports (memo, forwardRef, debounce, curried HOFs)', () => {
            const code = [
                'export const UserCard = React.memo(function UserCard(props) {',
                '    const onClick = () => helper(props);',
                '    return onClick;',
                '});',
                'export const TextInput = forwardRef((props, ref) => ({ props, ref }));',
                'export const saveSettings = debounce(async (settings) => settings, 300);',
                'function Checkout(props) { return props; }',
                'export default connect(function mapState(s) { return s; })(withErrorBoundary(Checkout));',
                'function helper(p) { return p; }',
            ].join('\n');

            const depth0 = transformCode({
                ...BASE_OPTIONS,
                code,
                exportedOnlyDepth: 0,
            });

            expect(Object.values(depth0.readableIds)).toEqual([
                'src/utils.ts;UserCard',
                'src/utils.ts;<anonymous>',
                'src/utils.ts;<anonymous>#1',
                'src/utils.ts;Checkout',
                'src/utils.ts;mapState',
            ]);
            expect(depth0.code).not.toContain(probeLookup('src/utils.ts;UserCard/onClick'));
            expect(depth0.code).not.toContain(probeLookup('src/utils.ts;helper'));
        });

        it('should handle exported classes, singletons, private methods, and class inheritance', () => {
            const code = [
                'class Base {',
                '    protected baseWork() { return this.basePrivate(); }',
                '    private basePrivate() { return 1; }',
                '}',
                'export class UserService extends Base {',
                '    constructor() { super(); this.#init(); }',
                '    public getUser() { return this.fetchUser(); }',
                '    handleSave = debounce(() => this.#save(), 200);',
                '    private fetchUser() { return super.baseWork(); }',
                '    #init() { return 0; }',
                '    #save() { return 2; }',
                '    #unused() { return 3; }',
                '}',
                'class CacheService {',
                '    get() { return this.read(); }',
                '    private read() { return 4; }',
                '}',
                'export const cache = new CacheService();',
            ].join('\n');

            const depth0 = transformCode({ ...BASE_OPTIONS, code, exportedOnlyDepth: 0 });
            expect(Object.values(depth0.readableIds)).toEqual([
                'src/utils.ts;UserService.getUser',
                'src/utils.ts;UserService/<anonymous>',
                'src/utils.ts;CacheService.get',
            ]);

            const depth1 = transformCode({ ...BASE_OPTIONS, code, exportedOnlyDepth: 1 });
            expect(Object.values(depth1.readableIds)).toEqual([
                'src/utils.ts;UserService.getUser',
                'src/utils.ts;UserService/<anonymous>',
                'src/utils.ts;UserService.fetchUser',
                'src/utils.ts;UserService.#init',
                'src/utils.ts;UserService.#save',
                'src/utils.ts;CacheService.get',
                'src/utils.ts;CacheService.read',
            ]);

            const depth2 = transformCode({ ...BASE_OPTIONS, code, exportedOnlyDepth: 2 });
            expect(Object.values(depth2.readableIds)).toContain('src/utils.ts;Base.baseWork');
            expect(Object.values(depth2.readableIds)).not.toContain(
                'src/utils.ts;Base.basePrivate',
            );
            expect(Object.values(depth2.readableIds)).not.toContain(
                'src/utils.ts;UserService.#unused',
            );
        });

        it('should follow intra-module call chains up to the configured depth without looping on cycles', () => {
            const code = [
                'export function entry(x) { return step1(x); }',
                'function step1(x) { return step2.call(null, x); }',
                'function step2(x) { return x > 0 ? step3(x) : step1(x + 1); }',
                'function step3(x) { return x; }',
                'function unreachable() { return 0; }',
            ].join('\n');

            const depth0 = transformCode({ ...BASE_OPTIONS, code, exportedOnlyDepth: 0 });
            expect(Object.values(depth0.readableIds)).toEqual(['src/utils.ts;entry']);

            const depth1 = transformCode({ ...BASE_OPTIONS, code, exportedOnlyDepth: 1 });
            expect(Object.values(depth1.readableIds)).toEqual([
                'src/utils.ts;entry',
                'src/utils.ts;step1',
            ]);

            const depth2 = transformCode({ ...BASE_OPTIONS, code, exportedOnlyDepth: 2 });
            expect(Object.values(depth2.readableIds)).toEqual([
                'src/utils.ts;entry',
                'src/utils.ts;step1',
                'src/utils.ts;step2',
            ]);

            const depth3 = transformCode({ ...BASE_OPTIONS, code, exportedOnlyDepth: 3 });
            expect(Object.values(depth3.readableIds)).toEqual([
                'src/utils.ts;entry',
                'src/utils.ts;step1',
                'src/utils.ts;step2',
                'src/utils.ts;step3',
            ]);
        });

        it('should resolve selective object member calls without instrumenting sibling members', () => {
            const code = [
                'const utils = {',
                '    used(x) { return x + 1; },',
                '    unused(x) { return x - 1; },',
                '};',
                'export function run(x) { return utils.used(x); }',
            ].join('\n');

            const depth1 = transformCode({ ...BASE_OPTIONS, code, exportedOnlyDepth: 1 });
            expect(Object.values(depth1.readableIds)).toEqual([
                'src/utils.ts;used',
                'src/utils.ts;run',
            ]);
        });

        it('should compose orthogonally with namedOnly for nested callbacks and helpers', () => {
            const code = [
                'export function Page(items) {',
                '    const ids = items.map((x) => formatItem(x));',
                '    const onClick = () => ids;',
                '    return formatList(onClick());',
                '}',
                'function formatList(ids) { return ids; }',
                'function formatItem(x) { return x.id; }',
            ].join('\n');

            const depth1All = transformCode({
                ...BASE_OPTIONS,
                code,
                exportedOnlyDepth: 1,
                namedOnly: false,
            });
            expect(Object.values(depth1All.readableIds)).toEqual([
                'src/utils.ts;Page',
                'src/utils.ts;Page/<anonymous>',
                'src/utils.ts;Page/onClick',
                'src/utils.ts;formatList',
            ]);

            const depth1Named = transformCode({
                ...BASE_OPTIONS,
                code,
                exportedOnlyDepth: 1,
                namedOnly: true,
            });
            expect(Object.values(depth1Named.readableIds)).toEqual([
                'src/utils.ts;Page',
                'src/utils.ts;Page/onClick',
                'src/utils.ts;formatList',
            ]);

            // At depth 2 + namedOnly, `formatItem` (called inside the anonymous `.map` callback)
            // is reachable and named, while the anonymous callback itself remains skipped.
            const depth2Named = transformCode({
                ...BASE_OPTIONS,
                code,
                exportedOnlyDepth: 2,
                namedOnly: true,
            });
            expect(Object.values(depth2Named.readableIds)).toEqual([
                'src/utils.ts;Page',
                'src/utils.ts;Page/onClick',
                'src/utils.ts;formatList',
                'src/utils.ts;formatItem',
            ]);
        });

        it('should support CommonJS exports and ignore shadowed local exports bindings', () => {
            const cjsCode = [
                'function helper() { return 1; }',
                'function direct() { return helper(); }',
                'module.exports = { direct, inline: () => 2 };',
                'exports.extra = () => 3;',
                'Object.assign(exports, { assigned() { return 4; } });',
                'function unused() { return 5; }',
            ].join('\n');

            const cjsDepth0 = transformCode({
                ...BASE_OPTIONS,
                filePath: '/repo/src/cjs.js',
                repositoryRoot: '/repo',
                code: cjsCode,
                exportedOnlyDepth: 0,
            });
            expect(Object.values(cjsDepth0.readableIds)).toEqual([
                'src/cjs.js;direct',
                'src/cjs.js;inline',
                'src/cjs.js;exports.extra',
                'src/cjs.js;assigned',
            ]);

            const shadowedCode = ['const exports = {};', 'exports.notExported = () => 1;'].join(
                '\n',
            );
            const shadowed = transformCode({
                ...BASE_OPTIONS,
                filePath: 'src/shadowed.js',
                code: shadowedCode,
                exportedOnlyDepth: 0,
            });
            expect(shadowed.instrumentedCount).toBe(0);
        });

        it('should support TypeScript export = and namespaces', () => {
            const tsExportEq = transformCode({
                ...BASE_OPTIONS,
                code: 'function main() { return helper(); } function helper() { return 1; } export = main;',
                exportedOnlyDepth: 0,
            });
            expect(Object.values(tsExportEq.readableIds)).toEqual(['src/utils.ts;main']);

            const nsCode = [
                'export namespace Api {',
                '    export function fetch() { return internal(); }',
                '    function internal() { return 1; }',
                '}',
                'namespace LocalHelpers {',
                '    export function clean(s: string) { return s.trim(); }',
                '    export function unused(s: string) { return s; }',
                '}',
                'export function run(s: string) { return LocalHelpers.clean(s); }',
            ].join('\n');

            const nsDepth0 = transformCode({ ...BASE_OPTIONS, code: nsCode, exportedOnlyDepth: 0 });
            expect(Object.values(nsDepth0.readableIds)).toEqual([
                'src/utils.ts;fetch',
                'src/utils.ts;run',
            ]);

            const nsDepth1 = transformCode({ ...BASE_OPTIONS, code: nsCode, exportedOnlyDepth: 1 });
            expect(Object.values(nsDepth1.readableIds)).toEqual([
                'src/utils.ts;fetch',
                'src/utils.ts;internal',
                'src/utils.ts;clean',
                'src/utils.ts;run',
            ]);
        });

        it('should preserve duplicate function ID suffixes when earlier non-exported functions are skipped', () => {
            const code = [
                'if (a) { function f() { return 1; } }',
                'export function f() { return 2; }',
            ].join('\n');

            const baseline = transformCode({ ...BASE_OPTIONS, code });
            const filtered = transformCode({ ...BASE_OPTIONS, code, exportedOnlyDepth: 0 });

            expect(Object.values(baseline.readableIds)).toEqual([
                'src/utils.ts;f',
                'src/utils.ts;f#1',
            ]);
            expect(Object.values(filtered.readableIds)).toEqual(['src/utils.ts;f#1']);
        });

        it('should follow JSX component references and ignore intrinsic HTML tags', () => {
            const code = [
                'function div() { return "shadow"; }',
                'function Row() { return <span />; }',
                'const Icons = { Star() { return <svg />; }, Unused() { return <svg />; } };',
                'export function Page() { return <div><Row /><Icons.Star /></div>; }',
            ].join('\n');

            const depth1 = transformCode({
                ...BASE_OPTIONS,
                filePath: '/src/Page.tsx',
                code,
                exportedOnlyDepth: 1,
            });
            expect(Object.values(depth1.readableIds)).toEqual([
                'src/Page.tsx;Row',
                'src/Page.tsx;Star',
                'src/Page.tsx;Page',
            ]);
        });

        it('should resolve shadowed function declarations and ignore TypeScript type-only references', () => {
            const code = [
                'class InternalModel { method() { return 1; } }',
                'function typeOnlyHelper() { return 2; }',
                'function format(format: string) { return format.trim(); }',
                'export function run(model: InternalModel): ReturnType<typeof typeOnlyHelper> {',
                '    return format(String(model)) as unknown as ReturnType<typeof typeOnlyHelper>;',
                '}',
            ].join('\n');

            const depth1 = transformCode({ ...BASE_OPTIONS, code, exportedOnlyDepth: 1 });
            expect(Object.values(depth1.readableIds)).toEqual([
                'src/utils.ts;format',
                'src/utils.ts;run',
            ]);
        });

        it('should resolve member-expression exports, selective destructuring, .bind, and fluent chains', () => {
            const memberAndDestructureCode = [
                'const api = { run() { return 1; }, onlyBound() { return 10; }, unused() { return 2; } };',
                'export const run = api.run;',
                'export const boundMethod = api.onlyBound.bind(api);',
                'function memberBound() { return 11; }',
                'const boundObj = { exec: memberBound.bind(null), skippedMember() { return 12; } };',
                'export const boundExec = boundObj.exec;',
                'function assignedBound() { return 14; }',
                'const assignedObj: Record<string, () => number> = {};',
                'assignedObj.exec = assignedBound.bind(null);',
                'export const assignedExec = assignedObj.exec;',
                'const sub = { leaf() { return 6; }, ignored() { return 7; } };',
                'const nested = { sub };',
                'const s = nested.sub;',
                'export const leaf = s.leaf;',
                'export const { picked } = { picked() { return 3; }, skipped() { return 4; } };',
                'function target() { return 5; }',
                'function partialArg() { return 18; }',
                'const bindCtx = { ctxUnused() { return 19; } };',
                'export const bound = target.bind(bindCtx, partialArg);',
                'function customBindArg() { return 20; }',
                'const customBinder = { bind(fn) { return fn; } };',
                'export const customBound = customBinder.bind(customBindArg);',
                'function hofRender() { return 16; }',
                'const eventBus = { bind(fn) { return fn; } };',
                'const busHolder = { bus: eventBus };',
                'const hofHandler = createHandler({ render: hofRender, bus: eventBus });',
                'export const boundHofHandler = hofHandler.bind(null);',
                'function hofMemberRender() { return 17; }',
                'const hofMemberHandler = createHandler({ render: hofMemberRender, bus: busHolder.bus });',
                'export const boundHofMemberHandler = hofMemberHandler.bind(null);',
                'function classFieldBound() { return 13; }',
                'export class BoundHost { onClick = classFieldBound.bind(this); }',
                'export const router = createRouter().get("/a", function getA() {}).post("/b", function postB() {});',
            ].join('\n');

            const depth0 = transformCode({
                ...BASE_OPTIONS,
                code: memberAndDestructureCode,
                exportedOnlyDepth: 0,
            });
            expect(Object.values(depth0.readableIds)).toEqual([
                'src/utils.ts;run',
                'src/utils.ts;onlyBound',
                'src/utils.ts;memberBound',
                'src/utils.ts;assignedBound',
                'src/utils.ts;leaf',
                'src/utils.ts;picked',
                'src/utils.ts;target',
                'src/utils.ts;partialArg',
                'src/utils.ts;customBindArg',
                'src/utils.ts;bind',
                'src/utils.ts;hofRender',
                'src/utils.ts;bind#1',
                'src/utils.ts;hofMemberRender',
                'src/utils.ts;classFieldBound',
                'src/utils.ts;getA',
                'src/utils.ts;postB',
            ]);
            expect(Object.values(depth0.readableIds)).not.toContain('src/utils.ts;ctxUnused');
        });

        it('should track post-declaration assignments on inline exports and Babel CJS chained exports', () => {
            const inlineAssignCode = [
                'export const api: Record<string, () => number> = {};',
                'api.get = () => 1;',
                'export let late: () => number;',
                'late = () => 2;',
                'export function Menu() { return 3; }',
                'Menu.Item = function MenuItem() { return 4; };',
            ].join('\n');

            const depth0 = transformCode({
                ...BASE_OPTIONS,
                code: inlineAssignCode,
                exportedOnlyDepth: 0,
            });
            expect(Object.values(depth0.readableIds)).toEqual([
                'src/utils.ts;api.get',
                'src/utils.ts;late',
                'src/utils.ts;Menu',
                'src/utils.ts;MenuItem',
            ]);

            const babelCjsCode = [
                'function Foo() { return 1; }',
                'var _default = exports.default = Foo;',
                'function unused() { return 2; }',
            ].join('\n');
            const cjsResult = transformCode({
                ...BASE_OPTIONS,
                filePath: '/repo/src/babel-cjs.js',
                repositoryRoot: '/repo',
                code: babelCjsCode,
                exportedOnlyDepth: 0,
            });
            expect(Object.values(cjsResult.readableIds)).toEqual(['src/babel-cjs.js;Foo']);
        });

        it('should resolve object-method this, nested-class field this, private field aliases, optional chaining, and spread objects', () => {
            const objectAndSpreadCode = [
                'const base = { shared() { return 1; }, untouched() { return 2; } };',
                'const api = {',
                '    ...base,',
                '    run() { return this.helper() + this?.optHelper() + this.lateHelper(); },',
                '    wrapped: debounce(function () { return this.wrappedTarget(); }, 100),',
                '    helper() { return 3; },',
                '    optHelper() { return 4; },',
                '    wrappedTarget() { return 7; },',
                '    unused() { return 5; },',
                '};',
                'api.lateHelper = () => 6;',
                'const sub = { leaf() { return 8; }, ignored() { return 9; } };',
                'const nested = { sub };',
                'const bag = { picked() { return 10; }, unpicked() { return 11; } };',
                'export function entry() {',
                '    const { picked } = bag;',
                '    const s = nested.sub;',
                '    return api?.run() + api.shared() + api.wrapped() + picked() + s.leaf();',
                '}',
            ].join('\n');

            const objDepth2 = transformCode({
                ...BASE_OPTIONS,
                code: objectAndSpreadCode,
                exportedOnlyDepth: 2,
            });
            expect(Object.values(objDepth2.readableIds)).toEqual([
                'src/utils.ts;shared',
                'src/utils.ts;run',
                'src/utils.ts;<anonymous>',
                'src/utils.ts;helper',
                'src/utils.ts;optHelper',
                'src/utils.ts;wrappedTarget',
                'src/utils.ts;api.lateHelper',
                'src/utils.ts;leaf',
                'src/utils.ts;picked',
                'src/utils.ts;entry',
            ]);

            const classCode = [
                'function fieldTarget() { return 1; }',
                'function extHelper() { return 2; }',
                'export class Service {',
                '    #handler = fieldTarget;',
                '    #impl = () => 7;',
                '    #bound = this.#boundImpl.bind(this);',
                '    #chained = this.#impl.bind(this);',
                '    publicAlias = this.#chained;',
                '    run() { return this.#handler() + this.#bound(); }',
                '    #boundImpl() { return 3; }',
                '    #unusedPrivate() { return 4; }',
                '}',
                'class BaseSecret {',
                '    #secret() { return 10; }',
                '    protected baseHelper() { return 11; }',
                '}',
                'const AliasedBase = BaseSecret;',
                'export class Derived extends AliasedBase {',
                '    callSuper() { return super.baseHelper() + this.#secret(); }',
                '    #secret() { return 12; }',
                '}',
                'export class Outer {',
                '    private save() { return 5; }',
                '    make() {',
                '        return class Inner {',
                '            #ext = extHelper;',
                '            h = () => this.#ext() + this.save();',
                '            save() { return 6; }',
                '        };',
                '    }',
                '}',
            ].join('\n');

            const classDepth2 = transformCode({
                ...BASE_OPTIONS,
                code: classCode,
                exportedOnlyDepth: 2,
            });
            expect(Object.values(classDepth2.readableIds)).toEqual([
                'src/utils.ts;fieldTarget',
                'src/utils.ts;extHelper',
                'src/utils.ts;Service.#impl',
                'src/utils.ts;Service.run',
                'src/utils.ts;Service.#boundImpl',
                'src/utils.ts;BaseSecret.baseHelper',
                'src/utils.ts;Derived.callSuper',
                'src/utils.ts;Derived.#secret',
                'src/utils.ts;Outer.make',
                'src/utils.ts;Outer.make/Inner.h',
                'src/utils.ts;Outer.make/Inner.save',
            ]);
            expect(Object.values(classDepth2.readableIds)).not.toContain('src/utils.ts;Outer.save');
            expect(Object.values(classDepth2.readableIds)).not.toContain(
                'src/utils.ts;BaseSecret.#secret',
            );
        });

        it('should resolve shadowed namespace locals, re-exported namespace aliases, and .call/.bind on functions with properties', () => {
            const nsCode = [
                'function impl() { return "outer"; }',
                'function topHelper() { return "top"; }',
                'export namespace Api {',
                '    const impl = () => "inner";',
                '    export const run = impl;',
                '}',
                'namespace LocalHelpers {',
                '    const clean = () => 1;',
                '    export const trimmed = clean;',
                '    export const external = topHelper;',
                '}',
                'function baseFn() { return 2; }',
                'baseFn.sub = () => 3;',
                'function boundFn() { return 4; }',
                'boundFn.extra = () => 5;',
                'function memberBoundTarget() { return 8; }',
                'const boundApi = { run: memberBoundTarget.bind(null), unused() { return 9; } };',
                'const spreadBase = { untouched() { return 10; } };',
                'const rpc = { ...spreadBase, call() { return 6; }, other() { return 7; } };',
                'export function entry() {',
                '    return LocalHelpers.trimmed() + LocalHelpers.external() + baseFn.call(null) + boundFn.bind(null)() + boundApi.run() + rpc.call();',
                '}',
            ].join('\n');

            const depth0 = transformCode({ ...BASE_OPTIONS, code: nsCode, exportedOnlyDepth: 0 });
            expect(Object.values(depth0.readableIds)).toEqual([
                'src/utils.ts;impl#1',
                'src/utils.ts;entry',
            ]);

            const depth1 = transformCode({ ...BASE_OPTIONS, code: nsCode, exportedOnlyDepth: 1 });
            expect(Object.values(depth1.readableIds)).toEqual([
                'src/utils.ts;topHelper',
                'src/utils.ts;impl#1',
                'src/utils.ts;clean',
                'src/utils.ts;baseFn',
                'src/utils.ts;boundFn',
                'src/utils.ts;memberBoundTarget',
                'src/utils.ts;call',
                'src/utils.ts;entry',
            ]);
        });

        it('should handle cyclic .bind, aliased method .bind, spread this.call(), and native .bind in namespaces', () => {
            const edgeCode = [
                'import { importedHelper } from "./ext";',
                'function cyclicFn() { return 1; }',
                'cyclicFn.bind = cyclicFn.bind(null);',
                'const cycA: Record<string, any> = {};',
                'const cycB: Record<string, any> = {};',
                'cycA.bind = cycB.bind(null);',
                'cycB.bind = cycA.bind(null);',
                'const methodApi = { run() { return 2; }, skipped() { return 3; } };',
                'const methodAlias = methodApi.run;',
                'const boundAlias = methodAlias.bind(null);',
                'const { run: destructuredRun } = methodApi;',
                'const boundDestructured = destructuredRun.bind(null);',
                'function assignedMemberTarget() { return 4; }',
                'const assignedHolder: Record<string, () => number> = {};',
                'assignedHolder.go = assignedMemberTarget.bind(null);',
                'const spreadBase = { untouched() { return 7; } };',
                'const spreadRpc = {',
                '    ...spreadBase,',
                '    call() { return 8; },',
                '    invoke() { return this.call(); },',
                '};',
                'export const invokeSpreadRpc = spreadRpc.invoke;',
                'function outerAlt() { return 15; }',
                'export namespace BoundNs {',
                '    function nsMixedLocal() { return 17; }',
                '    function nsWrappedLocal() { return 18; }',
                '    const mixedCallee = Math.random() > 0.5 ? outerAlt : nsMixedLocal;',
                '    const wrappedWithImport = wrap(nsWrappedLocal, importedHelper);',
                '    export const runMixed = mixedCallee.bind(null);',
                '    export const runWrapped = wrappedWithImport.bind(null);',
                '}',
                'namespace LocalBoundNs {',
                '    function nsLocalTarget() { return 12; }',
                '    function nsUnusedSibling() { return 20; }',
                '    export const runLocal = nsLocalTarget.bind(null);',
                '    export const unusedLocal = nsUnusedSibling;',
                '}',
                'const bindThisObj = { leakedMethod() { return 21; } };',
                'const bindThisHolder = { ctx: bindThisObj };',
                'function depth1BindTarget() { return 22; }',
                'function depth1PartialArg() { return 23; }',
                'function hofRenderDepth1() { return 13; }',
                'const depth1EventBus = { bind(fn: () => number) { return fn; } };',
                'const depth1BusHolder = { bus: depth1EventBus };',
                'const hofHandlerDepth1 = createHandler({ render: hofRenderDepth1, bus: depth1BusHolder.bus });',
                'const boundHofDepth1 = hofHandlerDepth1.bind(null);',
                'export function entry() {',
                '    const memberBoundAs = methodApi.run.bind(methodApi as any);',
                '    const nsBound = LocalBoundNs.runLocal.bind(LocalBoundNs);',
                '    return cyclicFn.bind(null) + cycA.bind(null) + boundAlias() + boundDestructured() + assignedHolder.go() + nsBound() + boundHofDepth1() + memberBoundAs() + depth1BindTarget.bind(bindThisObj, depth1PartialArg)() + depth1BindTarget.bind(bindThisHolder.ctx)();',
                '}',
            ].join('\n');

            const depth0 = transformCode({ ...BASE_OPTIONS, code: edgeCode, exportedOnlyDepth: 0 });
            expect(Object.values(depth0.readableIds)).toEqual([
                'src/utils.ts;invoke',
                'src/utils.ts;outerAlt',
                'src/utils.ts;nsMixedLocal',
                'src/utils.ts;nsWrappedLocal',
                'src/utils.ts;entry',
            ]);

            const depth1 = transformCode({ ...BASE_OPTIONS, code: edgeCode, exportedOnlyDepth: 1 });
            expect(Object.values(depth1.readableIds)).toEqual([
                'src/utils.ts;cyclicFn',
                'src/utils.ts;run',
                'src/utils.ts;assignedMemberTarget',
                'src/utils.ts;call',
                'src/utils.ts;invoke',
                'src/utils.ts;outerAlt',
                'src/utils.ts;nsMixedLocal',
                'src/utils.ts;nsWrappedLocal',
                'src/utils.ts;nsLocalTarget',
                'src/utils.ts;depth1BindTarget',
                'src/utils.ts;depth1PartialArg',
                'src/utils.ts;hofRenderDepth1',
                'src/utils.ts;bind',
                'src/utils.ts;entry',
            ]);
            expect(Object.values(depth1.readableIds)).not.toContain('src/utils.ts;untouched');
            expect(Object.values(depth1.readableIds)).not.toContain('src/utils.ts;skipped');
            expect(Object.values(depth1.readableIds)).not.toContain('src/utils.ts;nsUnusedSibling');
            expect(Object.values(depth1.readableIds)).not.toContain('src/utils.ts;leakedMethod');
        });

        it('should record exportedOnly-skipped helpers and zero-instrumented files in uninstrumentedFunctions when collectSymbols is enabled', () => {
            const mixedCode = [
                'function depth2(x) { return x + 2; }',
                'function depth1(x) { return depth2(x); }',
                'function orphan() { return 0; }',
                'export function entry(x) { return depth1(x); }',
            ].join('\n');

            const depth0 = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                exportedOnlyDepth: 0,
                collectSymbols: true,
            });
            expect(Object.values(depth0.readableIds)).toEqual(['src/utils.ts;entry']);
            expect(depth0.uninstrumentedFunctions.map((fn) => fn.readableId)).toEqual([
                'src/utils.ts;depth2',
                'src/utils.ts;depth1',
                'src/utils.ts;orphan',
            ]);

            const depth1 = transformCode({
                ...BASE_OPTIONS,
                code: mixedCode,
                exportedOnlyDepth: 1,
                collectSymbols: true,
            });
            expect(Object.values(depth1.readableIds)).toEqual([
                'src/utils.ts;depth1',
                'src/utils.ts;entry',
            ]);
            expect(depth1.uninstrumentedFunctions.map((fn) => fn.readableId)).toEqual([
                'src/utils.ts;depth2',
                'src/utils.ts;orphan',
            ]);

            const noExportsCode =
                'function internalHelper() { return 1; }\nconst hidden = () => 2;';
            const noExportsCollected = transformCode({
                ...BASE_OPTIONS,
                code: noExportsCode,
                exportedOnlyDepth: 0,
                collectSymbols: true,
            });
            expect(noExportsCollected.instrumentedCount).toBe(0);
            expect(noExportsCollected.uninstrumentedFunctions).toEqual([
                {
                    readableId: 'src/utils.ts;internalHelper',
                    start: { line: 1, column: 26 },
                    end: { line: 1, column: 38 },
                    parentReadableId: undefined,
                },
                {
                    readableId: 'src/utils.ts;hidden',
                    start: { line: 2, column: 21 },
                    end: { line: 2, column: 21 },
                    parentReadableId: undefined,
                },
            ]);

            const nonFnExportsCode = [
                'export const VERSION = "1.0.0";',
                'function helper() { return 1; }',
            ].join('\n');
            const nonFnExportsCollected = transformCode({
                ...BASE_OPTIONS,
                code: nonFnExportsCode,
                exportedOnlyDepth: 1,
                collectSymbols: true,
            });
            expect(nonFnExportsCollected.instrumentedCount).toBe(0);
            expect(nonFnExportsCollected.uninstrumentedFunctions).toEqual([
                {
                    readableId: 'src/utils.ts;helper',
                    start: { line: 2, column: 18 },
                    end: { line: 2, column: 30 },
                    parentReadableId: undefined,
                },
            ]);

            // With collectSymbols disabled, both fast-paths emit no uninstrumented functions.
            expect(
                transformCode({
                    ...BASE_OPTIONS,
                    code: noExportsCode,
                    exportedOnlyDepth: 0,
                    collectSymbols: false,
                }).uninstrumentedFunctions,
            ).toEqual([]);
            expect(
                transformCode({
                    ...BASE_OPTIONS,
                    code: nonFnExportsCode,
                    exportedOnlyDepth: 1,
                    collectSymbols: false,
                }).uninstrumentedFunctions,
            ).toEqual([]);
        });

        describe('custom .bind first-argument unwrapping', () => {
            it.each([
                {
                    name: 'inline function and arrow literals at depth 0',
                    depth: 0,
                    code: [
                        'const binder = { bind(fn: () => number) { return fn; } };',
                        'export const a = binder.bind(function inlineFn() { return 1; });',
                        'export const b = binder.bind(() => 2);',
                    ].join('\n'),
                    expected: [
                        'src/utils.ts;bind',
                        'src/utils.ts;inlineFn',
                        'src/utils.ts;<anonymous>',
                    ],
                },
                {
                    name: 'function-bound identifier aliases, casts, conditionals, and chained .bind at depth 0',
                    depth: 0,
                    code: [
                        'declare const cond: boolean;',
                        'function fnA() { return 1; }',
                        'const aliasA = fnA;',
                        'const fnB = () => 2;',
                        'function fnC() { return 3; }',
                        'function fnD() { return 4; }',
                        'let reassigned: () => number;',
                        'reassigned = fnB;',
                        'const ctx = { leaked() { return 0; } };',
                        'const binder = { bind(fn: () => number) { return fn; } };',
                        'export const a = binder.bind(cond ? (aliasA as any) : reassigned.bind(ctx));',
                        'export const b = binder[`bind`](fnC);',
                        'export const c = binder.bind(binder.bind(fnD));',
                    ].join('\n'),
                    expected: [
                        'src/utils.ts;fnA',
                        'src/utils.ts;fnB',
                        'src/utils.ts;fnC',
                        'src/utils.ts;fnD',
                        'src/utils.ts;bind',
                    ],
                },
                {
                    name: 'does not leak objects, classes, instances, namespaces, arrays, calls, or this as thisArg at depth 0',
                    depth: 0,
                    code: [
                        'function target() { return 1; }',
                        'const ctx = { objLeaked() { return 0; } };',
                        'class Svc { clsLeaked() { return 0; } }',
                        'const svc = new Svc();',
                        'namespace NS { export function nsLeaked() { return 0; } }',
                        'const arr = [function arrLeaked() { return 0; }];',
                        'export const e1 = target.bind(ctx);',
                        'export const e2 = target.bind(Svc);',
                        'export const e3 = target.bind(svc);',
                        'export const e4 = target.bind(NS);',
                        'export const e5 = target.bind(arr);',
                        'export const e6 = target.bind(Object.assign({}, ctx));',
                        'export class Host { run = target.bind(this); private hidden() { return 0; } }',
                    ].join('\n'),
                    expected: ['src/utils.ts;target'],
                },
                {
                    name: 'selective object property, class private field alias, and namespace .bind exports at depth 0',
                    depth: 0,
                    code: [
                        'function pickedFn() { return 1; }',
                        'function classBoundFn() { return 2; }',
                        'function skippedFn() { return 0; }',
                        'const binder = { bind(fn: () => number) { return fn; } };',
                        'const holder = { picked: binder.bind(pickedFn), skipped: binder.bind(skippedFn) };',
                        'export const eObj = holder.picked;',
                        'export namespace NS {',
                        '  function nsInner() { return 3; }',
                        '  export const bound = binder.bind(nsInner);',
                        '}',
                        'export class Host {',
                        '  #bound = binder.bind(classBoundFn);',
                        '  pub = this.#bound;',
                        '}',
                    ].join('\n'),
                    expected: [
                        'src/utils.ts;pickedFn',
                        'src/utils.ts;classBoundFn',
                        'src/utils.ts;bind',
                        'src/utils.ts;nsInner',
                    ],
                },
                {
                    name: 'unwraps direct function identifiers at depth 1 without leaking non-function thisArg',
                    depth: 1,
                    code: [
                        'declare const cond: boolean;',
                        'function target() { return 1; }',
                        'function fnA() { return 2; }',
                        'const aliasA = fnA;',
                        'const fnB = () => 3;',
                        'function fnC() { return 4; }',
                        'function fnD() { return 5; }',
                        'function fnE() { return 6; }',
                        'const ctx = { objLeaked() { return 0; } };',
                        'class Svc { clsLeaked() { return 0; } }',
                        'const svc = new Svc();',
                        'namespace NS { export function nsLeaked() { return 0; } }',
                        'const binder = { bind(fn: () => number) { return fn; }, unused() { return 0; } };',
                        'const preBinder = { bind(fn: () => number) { return fn; } };',
                        'const prebound = preBinder.bind(fnC);',
                        'export function run() {',
                        '  let x: unknown;',
                        '  let fallback = fnD;',
                        '  return [',
                        '    binder.bind(cond ? (aliasA as any) : fnB),',
                        '    binder.bind((fallback ??= fnE)),',
                        '    target.bind(cond ? ctx : svc),',
                        '    target.bind(Svc),',
                        '    target.bind(NS),',
                        '    target.bind((x = ctx)),',
                        '    prebound,',
                        '  ];',
                        '}',
                    ].join('\n'),
                    expected: [
                        'src/utils.ts;target',
                        'src/utils.ts;fnA',
                        'src/utils.ts;fnB',
                        'src/utils.ts;fnC',
                        'src/utils.ts;fnD',
                        'src/utils.ts;fnE',
                        'src/utils.ts;bind',
                        'src/utils.ts;bind#1',
                        'src/utils.ts;run',
                    ],
                },
                {
                    name: 'resolves namespace-exported custom .bind results referenced at depth 1',
                    depth: 1,
                    code: [
                        'function outerFn() { return 1; }',
                        'const binder = { bind(fn: () => number) { return fn; } };',
                        'namespace NS {',
                        '  export const bound = binder.bind(outerFn);',
                        '}',
                        'export function run() {',
                        '  return NS.bound;',
                        '}',
                    ].join('\n'),
                    expected: ['src/utils.ts;outerFn', 'src/utils.ts;bind', 'src/utils.ts;run'],
                },
            ])('should handle $name', ({ code, depth, expected }) => {
                const result = transformCode({
                    ...BASE_OPTIONS,
                    code,
                    exportedOnlyDepth: depth,
                });
                const ids = Object.values(result.readableIds);
                expect(ids).toEqual(expected);
            });

            it('should record non-leaked thisArg methods as uninstrumentedFunctions alongside instrumented .bind direct functions', () => {
                const code = [
                    'function boundCallback() { return 1; }',
                    'const ctx = { leakedThisArgMethod() { return 0; } };',
                    'class Svc { clsLeaked() { return 0; } }',
                    'const binder = { bind(fn: () => number) { return fn; } };',
                    'export const e1 = binder.bind(boundCallback);',
                    'export const e2 = boundCallback.bind(ctx);',
                    'export const e3 = boundCallback.bind(Svc);',
                ].join('\n');

                const result = transformCode({
                    ...BASE_OPTIONS,
                    code,
                    exportedOnlyDepth: 0,
                    collectSymbols: true,
                });

                expect(Object.values(result.readableIds)).toEqual([
                    'src/utils.ts;boundCallback',
                    'src/utils.ts;bind',
                ]);
                expect(result.uninstrumentedFunctions.map((fn) => fn.readableId)).toEqual([
                    'src/utils.ts;leakedThisArgMethod',
                    'src/utils.ts;Svc.clsLeaked',
                ]);
            });

            it('should terminate iteratively on cyclic and 2000-hop direct-function alias chains', () => {
                const lines = ['function target() { return 1; }', 'const a0 = target;'];
                for (let i = 1; i <= 2000; i++) {
                    lines.push(`const a${i} = a${i - 1};`);
                }
                lines.push('function depth1Target() { return 2; }', 'const b0 = depth1Target;');
                for (let i = 1; i <= 2000; i++) {
                    lines.push(`const b${i} = b${i - 1};`);
                }
                lines.push(
                    'let c1: () => number;',
                    'let c2: () => number;',
                    'c1 = c2;',
                    'c2 = c1;',
                    'const binder = { bind(fn: () => number) { return fn; } };',
                    'export const e0 = [binder.bind(a2000), binder.bind(c1)];',
                    'export function run() { return [binder.bind(b2000), binder.bind(c1)]; }',
                );
                const code = lines.join('\n');

                const d0 = transformCode({
                    ...BASE_OPTIONS,
                    code,
                    exportedOnlyDepth: 0,
                });
                const d0Ids = Object.values(d0.readableIds);
                expect(d0Ids).toEqual([
                    'src/utils.ts;target',
                    'src/utils.ts;bind',
                    'src/utils.ts;run',
                ]);

                const d1 = transformCode({
                    ...BASE_OPTIONS,
                    code,
                    exportedOnlyDepth: 1,
                });
                const d1Ids = Object.values(d1.readableIds);
                expect(d1Ids).toEqual([
                    'src/utils.ts;target',
                    'src/utils.ts;depth1Target',
                    'src/utils.ts;bind',
                    'src/utils.ts;run',
                ]);
            });
        });
    });

    describe('skip comments', () => {
        const SKIP_OPTIONS = { ...BASE_OPTIONS, honorSkipComments: true };

        it('should skip a const arrow function with a comment above', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: '// @dd-no-instrumentation\nconst fn = () => 1;',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedByCommentCount).toBe(1);
            expect(result.code).not.toContain('globalThis.$dd');
        });

        it('should skip an exported const arrow function with a comment above', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: '// @dd-no-instrumentation\nexport const fn = () => 1;',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedByCommentCount).toBe(1);
        });

        it('should skip a named function declaration with a comment above', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: '// @dd-no-instrumentation\nfunction greet() { return "hi"; }',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedByCommentCount).toBe(1);
        });

        it('should only skip the annotated declaration, not its successor', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: [
                    '// @dd-no-instrumentation',
                    'const fn1 = () => 1;',
                    'const fn2 = () => 2;',
                ].join('\n'),
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.skippedByCommentCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;fn2'));
            expect(result.code).not.toContain(probeLookup('src/utils.ts;fn1'));
        });

        it('should not skip an inner function when the outer function is annotated', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: [
                    '// @dd-no-instrumentation',
                    'function outer() {',
                    '  const inner = () => 1;',
                    '  return inner();',
                    '}',
                ].join('\n'),
            });

            // outer is skipped, but inner should still be instrumented
            expect(result.skippedByCommentCount).toBe(1);
            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;outer/inner'));
        });

        it('should skip all declarators in a multi-declarator const with a comment above', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: '// @dd-no-instrumentation\nconst a = () => 1, b = () => 2;',
            });

            // Both arrows share the same VariableDeclaration, so both are skipped
            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedByCommentCount).toBe(2);
        });

        it('should skip an exported function declaration with a comment above', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: '// @dd-no-instrumentation\nexport function greet() { return "hi"; }',
            });

            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedByCommentCount).toBe(1);
        });

        it('should not skip a function when the comment is on an unrelated prior statement', () => {
            const result = transformCode({
                ...SKIP_OPTIONS,
                code: ['// @dd-no-instrumentation', 'const x = 42;', 'const fn = () => 1;'].join(
                    '\n',
                ),
            });

            // The comment attaches to the `const x = 42` declaration, not to fn
            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;fn'));
        });
    });

    describe('quoted method names', () => {
        it('should instrument an object with a string-keyed method', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: "const obj = { 'my-method'() { return 1; } };",
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;my-method'));
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
        });

        it('should instrument an object with a numeric-keyed method', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const obj = { 42() { return 1; } };',
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup('src/utils.ts;42'));
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
        });

        it('should keep a method name containing a single quote out of the literal', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: `const obj = { "it's"() { return 1; } };`,
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.code).toContain(probeLookup("src/utils.ts;it's"));
            expect(Object.values(result.readableIds)).toEqual(["src/utils.ts;it's"]);
            expect(validateSyntax(result.code, '/src/utils.ts')).toBeNull();
        });
    });

    describe('function IDs', () => {
        const PROBE_ID_RX = /globalThis\.\$dd\?\.([A-Za-z][A-Za-z0-9_]{11})/g;
        // The readable IDs of the functions that the code's probe calls pass the hash of.
        const getProbeIds = (result: TransformResult) => {
            const matches = result.code.matchAll(PROBE_ID_RX);
            return [...matches].map(([, functionId]) => result.readableIds[functionId]);
        };

        // The generator isn't instrumented, but its name is taken all the same.
        const code = [
            '[1].map(() => 1);',
            '// @dd-no-instrumentation',
            '[2].map(() => 2);',
            '[3].map(function () { return 3; });',
            '{ function* f() {} }',
            '{ function f() { return 4; } }',
        ].join('\n');

        const cases: {
            description: string;
            options: Partial<TransformOptions>;
            expected: string[];
        }[] = [
            {
                description: 'number functions with the same name in source order',
                options: {},
                expected: [
                    'src/utils.ts;<anonymous>',
                    'src/utils.ts;<anonymous>#1',
                    'src/utils.ts;<anonymous>#2',
                    'src/utils.ts;f#1',
                ],
            },
            {
                description: 'keep the IDs of other functions when a skip comment skips one',
                options: { honorSkipComments: true },
                expected: [
                    'src/utils.ts;<anonymous>',
                    'src/utils.ts;<anonymous>#2',
                    'src/utils.ts;f#1',
                ],
            },
            {
                description: 'keep the IDs of other functions when functionTypes skips one',
                options: { functionTypes: ['arrowFunction', 'functionDeclaration'] },
                expected: [
                    'src/utils.ts;<anonymous>',
                    'src/utils.ts;<anonymous>#1',
                    'src/utils.ts;f#1',
                ],
            },
            {
                description: 'keep the IDs of named functions when namedOnly skips anonymous ones',
                options: { namedOnly: true },
                expected: ['src/utils.ts;f#1'],
            },
        ];

        test.each(cases)('should $description', ({ options, expected }) => {
            const result = transformCode({ ...BASE_OPTIONS, ...options, code });

            expect(getProbeIds(result)).toEqual(expected);
            expect(Object.values(result.readableIds).sort()).toEqual([...expected].sort());
        });

        it('should give the path relative to the repository root, without the query string', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function total() { return 1; }',
                filePath: '/repo/app/src/Cart.vue?vue&type=script&lang.ts',
                repositoryRoot: '/repo',
            });

            expect(getProbeIds(result)).toEqual(['app/src/Cart.vue;total']);
        });

        const hashCases = [
            { description: 'a short ID', readableId: 'a.js;f' },
            { description: 'an ID with quotes', readableId: `src/a.js;"it's"` },
            { description: 'an ID with a backslash', readableId: 'src/a.js;a\\b' },
            { description: 'an ID with line breaks', readableId: 'src/a.js;a\nb\r\u2028\u2029' },
            { description: 'a long ID', readableId: `src/${'deep/'.repeat(50)}a.js;Cart.total` },
        ];

        test.each(hashCases)(
            'should hash $description into a 12-character valid JS identifier',
            ({ readableId }) => {
                const functionId = hashFunctionId(readableId);

                expect(functionId).toMatch(/^[A-Za-z][A-Za-z0-9_]{11}$/);
                expect(hashFunctionId(readableId)).toBe(functionId);
            },
        );

        it('should hash the readable ID with split 5+7 SHA-256', () => {
            // Stable 12-character identifier combining a 5-character file-path hash prefix and a
            // 7-character full-ID hash suffix for `a.js;f`. Changing how IDs are hashed would
            // change the ID of every function.
            expect(hashFunctionId('a.js;f')).toBe('pRPKw8VMMUl1');
        });

        it('should give names that differ only in a lone surrogate different IDs', () => {
            // UTF-8 encodes every lone surrogate as U+FFFD.
            const result = transformCode({
                ...BASE_OPTIONS,
                code: "const obj = { '\\uD800'() { return 1; }, '\\uD801'() { return 2; }, '\\uFFFD'() { return 3; } };",
            });
            const readableIds = Object.values(result.readableIds).sort();
            const expected = ['src/utils.ts;\uD800', 'src/utils.ts;\uD801', 'src/utils.ts;�'];

            expect(readableIds).toEqual(expected.sort());
        });

        it('should not hash an ID as UTF-16 to the hash of another one as UTF-8', () => {
            // Both are the bytes 00 D8 80 00.
            const utf16Id = hashFunctionId('\uD800\u0080');
            const utf8Id = hashFunctionId('\u0000؀\u0000');

            expect(utf16Id).not.toBe(utf8Id);
        });

        it('should give functions with different readable IDs different function IDs', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function a() {} function b() {} const c = () => {}; [1].map(() => 1);',
            });
            const functionIds = Object.keys(result.readableIds);

            expect(functionIds).toHaveLength(4);
            expect(new Set(functionIds).size).toBe(4);
        });
    });

    describe('deterministic output', () => {
        it('should produce identical output across repeated transforms in the same process', () => {
            const options = {
                ...BASE_OPTIONS,
                code: [
                    'function add(a, b) { return a + b; }',
                    'const mul = (x, y) => x * y;',
                    'class Calc { sum(a, b) { return a + b; } }',
                ].join('\n'),
            };

            const result1 = transformCode(options);
            const result2 = transformCode(options);
            const result3 = transformCode(options);

            expect(result1.code).toBe(result2.code);
            expect(result2.code).toBe(result3.code);
            expect(result1.instrumentedCount).toBe(result2.instrumentedCount);
            expect(result2.instrumentedCount).toBe(result3.instrumentedCount);
        });
    });

    describe('full output (smoke tests)', () => {
        function normalizeCode(...lines: string[]): string {
            return lines.map((s) => s.trimStart()).join('\n');
        }

        it('should produce the expected output for a function with no arguments', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function getTime() { return Date.now(); }',
            });

            expect(result.code).toBe(
                `function getTime() {let $dd_p0=${probeLookup('src/utils.ts;getTime')}?.(0,this),$dd_rv0;try{ return ($dd_rv0=Date.now(),$dd_p0?$dd_p0($dd_rv0):$dd_rv0); }catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}}`,
            );
        });

        it('should produce the expected output for a function with no arguments but with locals', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function getTime() { const now = Date.now(); return now; }',
            });

            expect(result.code).toBe(
                `function getTime() {let $dd_p0=${probeLookup('src/utils.ts;getTime')}?.(0,this);try{ const now = Date.now(); return $dd_p0?$dd_p0(now,[now]):now; }catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}}`,
            );
        });

        it('should produce the expected output for a function with a single return', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { return a + b; }',
            });

            expect(result.code).toBe(
                `function add(a, b) {let $dd_p0=${probeLookup('src/utils.ts;add')}?.([a,b],this),$dd_rv0;try{ return ($dd_rv0=a + b,$dd_p0?$dd_p0($dd_rv0):$dd_rv0); }catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}}`,
            );
        });

        it('should emit ES2015-compatible hooks when supportsOptionalChaining is false', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                supportsOptionalChaining: false,
                code: 'function add(a, b) { return a + b; }',
            });
            const id = hashFunctionId('src/utils.ts;add');

            expect(result.code).toBe(
                `function add(a, b) {let $dd_p0=globalThis.$dd&&$dd.${id},$dd_rv0;if($dd_p0)$dd_p0=$dd_p0([a,b],this);try{ return ($dd_rv0=a + b,$dd_p0?$dd_p0($dd_rv0):$dd_rv0); }catch($dd_e){throw $dd_p0&&$dd_p0.$ddt($dd_e),$dd_e}}`,
            );
        });

        it('should call the Exception Replay hook with named arguments when exceptionReplay is enabled', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                exceptionReplay: true,
                code: 'function add(a, b) { return a + b; }',
            });
            const id = hashFunctionId('src/utils.ts;add');

            expect(result.code).toBe(
                `function add(a, b) {let $dd_p0=${probeLookup('src/utils.ts;add')}?.([a,b],this),$dd_rv0;try{ return ($dd_rv0=a + b,$dd_p0?$dd_p0($dd_rv0):$dd_rv0); }catch($dd_e){throw globalThis.$dc?.${id}?.($dd_e,$dd_p0,{a,b},this),$dd_e}}`,
            );
        });

        it('should call the Exception Replay hook with 0 placeholder for a function without parameters', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                exceptionReplay: true,
                code: 'function getTime() { return Date.now(); }',
            });

            expect(result.code).toContain(
                `catch($dd_e){throw globalThis.$dc?.${hashFunctionId('src/utils.ts;getTime')}?.($dd_e,$dd_p0,0,this),$dd_e}`,
            );
        });

        it('should produce the expected output for a function with local variables', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function add(a, b) { const sum = a + b; return sum; }',
            });

            expect(result.code).toBe(
                `function add(a, b) {let $dd_p0=${probeLookup('src/utils.ts;add')}?.([a,b],this);try{ const sum = a + b; return $dd_p0?$dd_p0(sum,[sum]):sum; }catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}}`,
            );
        });

        it('should produce the expected output for returns before local declarations', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f(flag) { if (flag) { return 1; } const later = 2; return later; }',
            });

            expect(result.code).toBe(
                `function f(flag) {let $dd_p0=${probeLookup('src/utils.ts;f')}?.([flag],this);try{ if (flag) { return $dd_p0?$dd_p0(1):1; } const later = 2; return $dd_p0?$dd_p0(later,[later]):later; }catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}}`,
            );
        });

        it('should produce the expected output for returns before shadowing locals', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function f() { let a = 1; if (a) { return; let a = 2; return a; } }',
            });

            expect(result.code).toBe(
                `function f() {let $dd_p0=${probeLookup('src/utils.ts;f')}?.(0,this);try{ let a = 1; if (a) { return $dd_p0?.(); let a = 2; return $dd_p0?$dd_p0(a,[a]):a; } ;$dd_p0?.(void 0,[a]);}catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}}`,
            );
        });

        it('should produce the expected output for an arrow function with expression body', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const double = (x) => x * 2;',
            });

            expect(result.code).toBe(
                `const double = (x) => {let $dd_p0=${probeLookup('src/utils.ts;double')}?.([x],this),$dd_rv0;try{return($dd_rv0=x * 2,$dd_p0?$dd_p0($dd_rv0):$dd_rv0)}catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}};`,
            );
        });

        it('should produce the expected output for an arrow function with parenthesized expression body', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'const getObj = (x) => ({key: x});',
            });

            expect(result.code).toBe(
                `const getObj = (x) => {let $dd_p0=${probeLookup('src/utils.ts;getObj')}?.([x],this),$dd_rv0;try{return($dd_rv0={key: x},$dd_p0?$dd_p0($dd_rv0):$dd_rv0)}catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}};`,
            );
        });

        it('should produce the expected output for an arrow in a derived constructor super call', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: normalizeCode(
                    'class A {}',
                    'class B extends A {',
                    '  constructor(items) {',
                    '    super(items.map((x) => x * 2));',
                    '  }',
                    '}',
                ),
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    'class A {}',
                    'class B extends A {',
                    '  constructor(items) {let $dd_t;',
                    `    ($dd_t=super(items.map((x) => {let $dd_p0=${probeLookup('src/utils.ts;B.constructor/<anonymous>')}?.([x],$dd_t),$dd_rv0;try{return($dd_rv0=x * 2,$dd_p0?$dd_p0($dd_rv0,0,$dd_t):$dd_rv0)}catch($dd_e){throw $dd_p0?.$ddt($dd_e,0,$dd_t),$dd_e}})));`,
                    '  }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for an arrow body super call in a derived constructor', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: normalizeCode(
                    'class A {}',
                    'class B extends A {',
                    '  constructor(args) {',
                    '    const init = () => super(args);',
                    '    init();',
                    '  }',
                    '}',
                ),
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    'class A {}',
                    'class B extends A {',
                    '  constructor(args) {let $dd_t;',
                    `    const init = () => {let $dd_p0=${probeLookup('src/utils.ts;B.constructor/init')}?.(0,$dd_t),$dd_rv0;try{return($dd_rv0=($dd_t=super(args)),$dd_p0?$dd_p0($dd_rv0,0,$dd_t):$dd_rv0)}catch($dd_e){throw $dd_p0?.$ddt($dd_e,0,$dd_t),$dd_e}};`,
                    '    init();',
                    '  }',
                    '}',
                ),
            );
        });

        it('should produce the expected output for a function with no return statement', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function log(msg) { console.log(msg); }',
            });

            expect(result.code).toBe(
                `function log(msg) {let $dd_p0=${probeLookup('src/utils.ts;log')}?.([msg],this);try{ console.log(msg); ;$dd_p0?.();}catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}}`,
            );
        });

        it('should produce the expected output for a function with multiple returns', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function abs(x) { if (x < 0) { return -x; } return x; }',
            });

            expect(result.code).toBe(
                `function abs(x) {let $dd_p0=${probeLookup('src/utils.ts;abs')}?.([x],this);try{ if (x < 0) { return $dd_p0?$dd_p0(-x):-x; } return $dd_p0?$dd_p0(x):x; }catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}}`,
            );
        });

        it('should produce the expected output for a function with a bare return', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function earlyExit(x) { if (!x) { return; } console.log(x); }',
            });

            expect(result.code).toBe(
                `function earlyExit(x) {let $dd_p0=${probeLookup('src/utils.ts;earlyExit')}?.([x],this);try{ if (!x) { return $dd_p0?.(); } console.log(x); ;$dd_p0?.();}catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}}`,
            );
        });

        it('should produce the expected output for a brace-less bare return', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: 'function earlyExit(x) { if (!x) return; console.log(x); }',
            });

            expect(result.code).toBe(
                `function earlyExit(x) {let $dd_p0=${probeLookup('src/utils.ts;earlyExit')}?.([x],this);try{ if (!x) return $dd_p0?.(); console.log(x); ;$dd_p0?.();}catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}}`,
            );
        });

        it('should omit the trailing return for a function with exhaustive if/else returns', () => {
            const result = transformCode({
                ...BASE_OPTIONS,
                code: normalizeCode(
                    'function sign(x) {',
                    '  if (x > 0) {',
                    '    return 1;',
                    '  } else {',
                    '    return -1;',
                    '  }',
                    '}',
                ),
            });

            expect(normalizeCode(result.code)).toBe(
                normalizeCode(
                    `function sign(x) {let $dd_p0=${probeLookup('src/utils.ts;sign')}?.([x],this);try{`,
                    '  if (x > 0) {',
                    '    return $dd_p0?$dd_p0(1):1;',
                    '  } else {',
                    '    return $dd_p0?$dd_p0(-1):-1;',
                    '  }',
                    '}catch($dd_e){throw $dd_p0?.$ddt($dd_e),$dd_e}}',
                ),
            );
        });
    });

    describe('uninstrumented function symbol collection', () => {
        it('should collect skipped functions with line ranges and parent readable IDs', () => {
            const code = [
                'class Widget {',
                '    constructor(value) {',
                '        this.onReady = () => value;',
                '    }',
                '    *items() {',
                '        yield 1;',
                '    }',
                '}',
                '// @dd-no-instrumentation',
                'function hotPath() {',
                '    function inner() { return 1; }',
                '    return inner();',
                '}',
                'function outer() {',
                '    return [1].map((x) => x * 2);',
                '}',
            ].join('\n');

            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                honorSkipComments: true,
                namedOnly: true,
            });

            expect(result.instrumentedCount).toBe(3);
            expect(result.uninstrumentedFunctions).toEqual([
                {
                    readableId: 'src/utils.ts;Widget.constructor',
                    start: { line: 2, column: 23 },
                    end: { line: 4, column: 4 },
                    parentReadableId: undefined,
                },
                {
                    readableId: 'src/utils.ts;Widget.items',
                    start: { line: 5, column: 13 },
                    end: { line: 7, column: 4 },
                    parentReadableId: undefined,
                },
                {
                    readableId: 'src/utils.ts;hotPath',
                    start: { line: 10, column: 19 },
                    end: { line: 13, column: 0 },
                    parentReadableId: undefined,
                },
                {
                    readableId: 'src/utils.ts;outer/<anonymous>',
                    start: { line: 15, column: 26 },
                    end: { line: 15, column: 30 },
                    parentReadableId: 'src/utils.ts;outer',
                },
            ]);
        });

        it('should collect all functions without modifying code when instrument is false', () => {
            const code = [
                'export function outer(x) {',
                '    const inner = (y) => x + y;',
                '    return inner(1);',
                '}',
            ].join('\n');

            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                instrument: false,
            });

            expect(result.code).toBe(code);
            expect(result.map).toBeUndefined();
            expect(result.instrumentedCount).toBe(0);
            expect(result.totalFunctions).toBe(0);
            expect(result.readableIds).toEqual({});
            expect(result.uninstrumentedFunctions).toEqual([
                {
                    readableId: 'src/utils.ts;outer',
                    start: { line: 1, column: 25 },
                    end: { line: 4, column: 0 },
                    parentReadableId: undefined,
                },
                {
                    readableId: 'src/utils.ts;outer/inner',
                    start: { line: 2, column: 25 },
                    end: { line: 2, column: 29 },
                    parentReadableId: 'src/utils.ts;outer',
                },
            ]);
        });

        it('should still collect functions as uninstrumented for files with unsupported imports', () => {
            const code = [
                'import worker from "foo?worker";',
                'export function run() {',
                '    return worker;',
                '}',
            ].join('\n');

            const result = transformCode({
                ...BASE_OPTIONS,
                code,
            });

            expect(result.code).toBe(code);
            expect(result.map).toBeUndefined();
            expect(result.instrumentedCount).toBe(0);
            expect(result.skippedFileCount).toBe(1);
            expect(result.uninstrumentedFunctions).toEqual([
                {
                    readableId: 'src/utils.ts;run',
                    start: { line: 2, column: 22 },
                    end: { line: 4, column: 0 },
                    parentReadableId: undefined,
                },
            ]);
        });

        it('should skip collecting uninstrumented symbols when collectSymbols is false', () => {
            const code = [
                'class Widget {',
                '    constructor() {}',
                '    render() { return 1; }',
                '}',
            ].join('\n');

            const result = transformCode({
                ...BASE_OPTIONS,
                code,
                collectSymbols: false,
            });

            expect(result.instrumentedCount).toBe(1);
            expect(result.uninstrumentedFunctions).toEqual([]);

            const unsupportedCode =
                'import w from "foo?worker";\nexport function run() { return w; }';
            const skippedResult = transformCode({
                ...BASE_OPTIONS,
                code: unsupportedCode,
                collectSymbols: false,
            });

            expect(skippedResult.code).toBe(unsupportedCode);
            expect(skippedResult.skippedFileCount).toBe(1);
            expect(skippedResult.uninstrumentedFunctions).toEqual([]);
        });

        it('should not name anonymous functions after synthetic $dd_rv temporaries when re-parsing instrumented code', () => {
            const code = [
                'export function setup() {',
                '    return () => 1;',
                '}',
                'export const curry = (a) => (b) => a + b;',
                'export function makeGen() {',
                '    return function* () {',
                '        yield 1;',
                '    };',
                '}',
            ].join('\n');

            const instrumented = transformCode({
                ...BASE_OPTIONS,
                code,
                instrument: true,
                collectSymbols: false,
            });
            const knownReadableIds = new Set(Object.values(instrumented.readableIds));

            const recovered = transformCode({
                ...BASE_OPTIONS,
                code: instrumented.code,
                instrument: false,
                collectSymbols: true,
            });
            const remaining = recovered.uninstrumentedFunctions.filter(
                (fn) => !knownReadableIds.has(fn.readableId),
            );

            expect(
                recovered.uninstrumentedFunctions.some((fn) => fn.readableId.includes('$dd_rv')),
            ).toBe(false);
            expect(remaining.map((fn) => fn.readableId)).toEqual([
                'src/utils.ts;makeGen/<anonymous>',
            ]);
        });
    });
});

interface RuntimeGlobal {
    result: unknown;
}

interface RuntimeSandbox {
    globalThis: RuntimeGlobal;
}

// TODO: Investigate if we can use this in more tests.
function runTransformedFunction(code: string): unknown {
    const runtimeGlobal: RuntimeGlobal = { result: undefined };
    const sandbox: RuntimeSandbox = {
        globalThis: runtimeGlobal,
    };
    const executableCode = `${code}\nglobalThis.result = f();`;
    // A transform regression can turn a loop into an infinite one; fail instead of hanging.
    runInNewContext(executableCode, sandbox, { timeout: 1_000 });
    return runtimeGlobal.result;
}

function collectStringLiterals(code: string): string[] {
    const literals: string[] = [];
    const visit = (node: unknown): void => {
        if (!node || typeof node !== 'object') {
            return;
        }
        const { type, value } = node as { type?: unknown; value?: unknown };
        if (type === 'StringLiteral' && typeof value === 'string') {
            literals.push(value);
        }
        Object.values(node).forEach(visit);
    };
    visit(parse(code, { sourceType: 'unambiguous' }).program);
    return literals;
}

function validateSyntax(code: string, filePath: string): string | null {
    try {
        parse(code, {
            sourceType: 'unambiguous',
            plugins: ['jsx', 'typescript'],
            sourceFilename: filePath,
        });
        return null;
    } catch (e: unknown) {
        return e instanceof Error ? e.message : String(e);
    }
}
