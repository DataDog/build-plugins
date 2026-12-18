// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type _traverse from '@babel/traverse';
import type * as t from '@babel/types';

import type { BabelBinding, BabelPath, BabelTypesModule } from './babel-path.types';

type TraverseFn = typeof _traverse;

/**
 * Fast regex guard for files that cannot contain ESM or CommonJS exports.
 * Mirrors `HAS_FUNCTION_SYNTAX`: lets the plugin skip parsing non-exporting files
 * altogether when `exportedOnly` is enabled.
 */
export const HAS_EXPORT_SYNTAX = /\bexport\b|\bexports\b/;

interface MemberRef {
    objectName: string;
    propName: string;
}

interface ExtractedFunctions {
    functions: t.Function[];
    referencedIds: string[];
    memberRefs: MemberRef[];
    directMemberAliases: MemberRef[];
    thisMemberRefs: string[];
    members: Map<string, t.Function[]>;
    memberAliases: Map<string, string[]>;
    memberMemberRefs: Map<string, MemberRef[]>;
    spreadAliases: string[];
    directFunctions: t.Function[];
    directAliases: string[];
    bindArgIds: string[];
    memberBindArgIds: Map<string, string[]>;
}

interface ScopeNameTable {
    declaredNames: Set<string>;
    fns: Map<string, t.Function[]>;
    aliases: Map<string, string[]>;
    memberRefs: Map<string, MemberRef[]>;
    directMemberAliases: Map<string, MemberRef[]>;
    members: Map<string, Map<string, t.Function[]>>;
    memberAliases: Map<string, Map<string, string[]>>;
    memberMemberRefs: Map<string, Map<string, MemberRef[]>>;
    spreadAliases: Map<string, string[]>;
    directFns: Map<string, t.Function[]>;
    directAliases: Map<string, string[]>;
    bindArgIds: Map<string, string[]>;
    memberBindArgIds: Map<string, Map<string, string[]>>;
}

interface BindingMemberRef {
    binding: BabelBinding;
    propName: string;
}

interface MemberBucket {
    fns: Map<string, t.Function[]>;
    aliases: Map<string, Set<BabelBinding>>;
    memberRefs: Map<string, BindingMemberRef[]>;
    thisAliases: Map<string, Set<string>>;
    bindArgAliases: Map<string, Set<BabelBinding>>;
}

interface ObjectMemberInfo {
    bucket: MemberBucket;
    spreadBindings: Set<BabelBinding>;
}

type ThisOwner = { kind: 'class'; node: t.Class } | { kind: 'object'; node: t.ObjectExpression };

function createExtracted(): ExtractedFunctions {
    return {
        functions: [],
        referencedIds: [],
        memberRefs: [],
        directMemberAliases: [],
        thisMemberRefs: [],
        members: new Map(),
        memberAliases: new Map(),
        memberMemberRefs: new Map(),
        spreadAliases: [],
        directFunctions: [],
        directAliases: [],
        bindArgIds: [],
        memberBindArgIds: new Map(),
    };
}

function createScopeNameTable(): ScopeNameTable {
    return {
        declaredNames: new Set(),
        fns: new Map(),
        aliases: new Map(),
        memberRefs: new Map(),
        directMemberAliases: new Map(),
        members: new Map(),
        memberAliases: new Map(),
        memberMemberRefs: new Map(),
        spreadAliases: new Map(),
        directFns: new Map(),
        directAliases: new Map(),
        bindArgIds: new Map(),
        memberBindArgIds: new Map(),
    };
}

function createMemberBucket(): MemberBucket {
    return {
        fns: new Map(),
        aliases: new Map(),
        memberRefs: new Map(),
        thisAliases: new Map(),
        bindArgAliases: new Map(),
    };
}

function addMapList<K, V>(map: Map<K, V[]>, key: K, value: V): void {
    const existing = map.get(key);
    if (existing) {
        existing.push(value);
    } else {
        map.set(key, [value]);
    }
}

function addMapSet<K, V>(map: Map<K, Set<V>>, key: K, value: V): void {
    let existing = map.get(key);
    if (!existing) {
        existing = new Set();
        map.set(key, existing);
    }
    existing.add(value);
}

function addNestedMapList<K1, K2, V>(
    map: Map<K1, Map<K2, V[]>>,
    outerKey: K1,
    innerKey: K2,
    value: V,
): void {
    let inner = map.get(outerKey);
    if (!inner) {
        inner = new Map();
        map.set(outerKey, inner);
    }
    addMapList(inner, innerKey, value);
}

function mergeExtracted(target: ExtractedFunctions, source: ExtractedFunctions): void {
    target.functions.push(...source.functions);
    target.referencedIds.push(...source.referencedIds);
    target.memberRefs.push(...source.memberRefs);
    target.directMemberAliases.push(...source.directMemberAliases);
    target.thisMemberRefs.push(...source.thisMemberRefs);
    target.spreadAliases.push(...source.spreadAliases);
    target.bindArgIds.push(...source.bindArgIds);
    for (const [prop, fns] of source.members) {
        for (const fn of fns) {
            addMapList(target.members, prop, fn);
        }
    }
    for (const [prop, aliases] of source.memberAliases) {
        for (const alias of aliases) {
            addMapList(target.memberAliases, prop, alias);
        }
    }
    for (const [prop, refs] of source.memberMemberRefs) {
        for (const ref of refs) {
            addMapList(target.memberMemberRefs, prop, ref);
        }
    }
    for (const [prop, ids] of source.memberBindArgIds) {
        for (const id of ids) {
            addMapList(target.memberBindArgIds, prop, id);
        }
    }
}

function pickPropertyFromExtracted(
    source: ExtractedFunctions,
    propName: string,
    target: ExtractedFunctions,
): void {
    const propFns = source.members.get(propName);
    if (propFns) {
        target.functions.push(...propFns);
    }
    const propAliases = source.memberAliases.get(propName);
    if (propAliases) {
        target.referencedIds.push(...propAliases);
        target.spreadAliases.push(...propAliases);
    }
    const propMemberRefs = source.memberMemberRefs.get(propName);
    if (propMemberRefs) {
        target.memberRefs.push(...propMemberRefs);
        target.directMemberAliases.push(...propMemberRefs);
    }
    const propBindArgIds = source.memberBindArgIds.get(propName);
    if (propBindArgIds) {
        target.bindArgIds.push(...propBindArgIds);
    }
    for (const spreadName of source.spreadAliases) {
        const ref = { objectName: spreadName, propName };
        target.memberRefs.push(ref);
        target.directMemberAliases.push(ref);
    }
}

/**
 * Unwraps TypeScript type assertions, non-null assertions, satisfies expressions,
 * and parenthesized expressions to expose the underlying runtime expression.
 */
function unwrapExpression(expr: t.Expression, typesModule: BabelTypesModule): t.Expression {
    let current = expr;
    while (
        typesModule.isTSAsExpression(current) ||
        typesModule.isTSTypeAssertion(current) ||
        typesModule.isTSNonNullExpression(current) ||
        typesModule.isTSSatisfiesExpression(current) ||
        typesModule.isTSInstantiationExpression(current) ||
        typesModule.isParenthesizedExpression(current)
    ) {
        current = current.expression;
    }
    return current;
}

/**
 * Returns a static property name string for a property key (Identifier, PrivateName,
 * StringLiteral, NumericLiteral) when statically determinable, or `undefined`.
 */
function getStaticPropertyName(
    key: t.Node,
    computed: boolean,
    typesModule: BabelTypesModule,
): string | undefined {
    if (typesModule.isPrivateName(key)) {
        return `#${key.id.name}`;
    }
    if (!computed && typesModule.isIdentifier(key)) {
        return key.name;
    }
    if (typesModule.isStringLiteral(key)) {
        return key.value;
    }
    if (typesModule.isNumericLiteral(key)) {
        return String(key.value);
    }
    if (
        typesModule.isTemplateLiteral(key) &&
        key.expressions.length === 0 &&
        key.quasis.length === 1
    ) {
        return key.quasis[0].value.cooked ?? key.quasis[0].value.raw;
    }
    return undefined;
}

/**
 * Extracts direct function literals and function-bound identifier aliases from an
 * expression (including both the receiver and first argument of nested `.bind(...)`
 * calls) without pulling methods out of objects, classes, instances, arrays,
 * or non-`.bind` calls.
 */
function extractDirectFunctionTargets(
    expr: t.Expression,
    fnsOut: t.Function[],
    idsOut: string[],
    typesModule: BabelTypesModule,
): void {
    const unwrapped = unwrapExpression(expr, typesModule);

    if (
        typesModule.isFunctionExpression(unwrapped) ||
        typesModule.isArrowFunctionExpression(unwrapped)
    ) {
        fnsOut.push(unwrapped);
        return;
    }

    if (typesModule.isIdentifier(unwrapped)) {
        idsOut.push(unwrapped.name);
        return;
    }

    if (typesModule.isConditionalExpression(unwrapped)) {
        extractDirectFunctionTargets(unwrapped.consequent, fnsOut, idsOut, typesModule);
        extractDirectFunctionTargets(unwrapped.alternate, fnsOut, idsOut, typesModule);
        return;
    }

    if (typesModule.isLogicalExpression(unwrapped)) {
        if (unwrapped.operator !== '&&') {
            extractDirectFunctionTargets(unwrapped.left, fnsOut, idsOut, typesModule);
        }
        extractDirectFunctionTargets(unwrapped.right, fnsOut, idsOut, typesModule);
        return;
    }

    if (typesModule.isSequenceExpression(unwrapped) && unwrapped.expressions.length > 0) {
        const lastExpr = unwrapped.expressions[unwrapped.expressions.length - 1];
        extractDirectFunctionTargets(lastExpr, fnsOut, idsOut, typesModule);
        return;
    }

    if (
        typesModule.isAssignmentExpression(unwrapped) &&
        (unwrapped.operator === '=' ||
            unwrapped.operator === '||=' ||
            unwrapped.operator === '??=' ||
            unwrapped.operator === '&&=')
    ) {
        extractDirectFunctionTargets(unwrapped.right, fnsOut, idsOut, typesModule);
        if (
            (unwrapped.operator === '||=' || unwrapped.operator === '??=') &&
            typesModule.isExpression(unwrapped.left)
        ) {
            extractDirectFunctionTargets(unwrapped.left, fnsOut, idsOut, typesModule);
        }
        return;
    }

    if (
        (typesModule.isCallExpression(unwrapped) ||
            typesModule.isOptionalCallExpression(unwrapped)) &&
        typesModule.isExpression(unwrapped.callee)
    ) {
        const unwrappedCallee = unwrapExpression(unwrapped.callee, typesModule);
        if (
            typesModule.isMemberExpression(unwrappedCallee) ||
            typesModule.isOptionalMemberExpression(unwrappedCallee)
        ) {
            const calleeProp = getStaticPropertyName(
                unwrappedCallee.property,
                unwrappedCallee.computed,
                typesModule,
            );
            if (calleeProp === 'bind') {
                extractDirectFunctionTargets(unwrappedCallee.object, fnsOut, idsOut, typesModule);
                const nestedArg = unwrapped.arguments[0];
                if (
                    nestedArg &&
                    !typesModule.isSpreadElement(nestedArg) &&
                    typesModule.isExpression(nestedArg)
                ) {
                    extractDirectFunctionTargets(nestedArg, fnsOut, idsOut, typesModule);
                }
            }
        }
    }
}

function isPrivateClassMember(member: t.Node, typesModule: BabelTypesModule): boolean {
    if (typesModule.isClassPrivateMethod(member) || typesModule.isClassPrivateProperty(member)) {
        return true;
    }
    return (
        (typesModule.isClassMethod(member) ||
            typesModule.isClassProperty(member) ||
            typesModule.isClassAccessorProperty(member)) &&
        member.accessibility === 'private'
    );
}

/**
 * Extracts functions exposed by an expression, unwrapping HOF calls, curried calls,
 * `.bind(...)`, fluent chains, `new Service()` singletons, object/array literals,
 * member expressions, conditionals, logical, and sequence expressions.
 */
function extractFromExpression(
    expr: t.Expression,
    out: ExtractedFunctions,
    typesModule: BabelTypesModule,
): void {
    const unwrapped = unwrapExpression(expr, typesModule);

    if (
        typesModule.isFunctionExpression(unwrapped) ||
        typesModule.isArrowFunctionExpression(unwrapped)
    ) {
        out.functions.push(unwrapped);
        return;
    }

    if (typesModule.isIdentifier(unwrapped)) {
        out.referencedIds.push(unwrapped.name);
        out.spreadAliases.push(unwrapped.name);
        return;
    }

    if (
        typesModule.isMemberExpression(unwrapped) ||
        typesModule.isOptionalMemberExpression(unwrapped)
    ) {
        const propName = getStaticPropertyName(unwrapped.property, unwrapped.computed, typesModule);
        const unwrappedObj = unwrapExpression(unwrapped.object, typesModule);
        if (typesModule.isIdentifier(unwrappedObj) && propName !== undefined) {
            const ref = { objectName: unwrappedObj.name, propName };
            out.memberRefs.push(ref);
            out.directMemberAliases.push(ref);
            return;
        }
        if (typesModule.isThisExpression(unwrappedObj) && propName !== undefined) {
            out.thisMemberRefs.push(propName);
            return;
        }
        if (typesModule.isObjectExpression(unwrappedObj) && propName !== undefined) {
            const objSub = createExtracted();
            extractFromExpression(unwrappedObj, objSub, typesModule);
            pickPropertyFromExtracted(objSub, propName, out);
            return;
        }
        extractFromExpression(unwrappedObj, out, typesModule);
        return;
    }

    if (typesModule.isClassExpression(unwrapped)) {
        extractFromClass(unwrapped, out, typesModule);
        return;
    }

    if (typesModule.isObjectExpression(unwrapped)) {
        for (const prop of unwrapped.properties) {
            if (typesModule.isObjectMethod(prop)) {
                out.functions.push(prop);
                const keyName = getStaticPropertyName(prop.key, prop.computed, typesModule);
                if (keyName !== undefined) {
                    addMapList(out.members, keyName, prop);
                }
            } else if (typesModule.isObjectProperty(prop) && typesModule.isExpression(prop.value)) {
                const sub = createExtracted();
                extractFromExpression(prop.value, sub, typesModule);
                out.functions.push(...sub.functions);
                out.referencedIds.push(...sub.referencedIds);
                out.memberRefs.push(...sub.memberRefs);
                out.thisMemberRefs.push(...sub.thisMemberRefs);
                out.bindArgIds.push(...sub.bindArgIds);
                const keyName = getStaticPropertyName(prop.key, prop.computed, typesModule);
                if (keyName !== undefined) {
                    for (const fn of sub.functions) {
                        addMapList(out.members, keyName, fn);
                    }
                    for (const ref of sub.referencedIds) {
                        addMapList(out.memberAliases, keyName, ref);
                    }
                    for (const mref of sub.memberRefs) {
                        addMapList(out.memberMemberRefs, keyName, mref);
                    }
                    for (const id of sub.bindArgIds) {
                        addMapList(out.memberBindArgIds, keyName, id);
                    }
                }
            } else if (typesModule.isSpreadElement(prop)) {
                const sub = createExtracted();
                extractFromExpression(prop.argument, sub, typesModule);
                mergeExtracted(out, sub);
            }
        }
        return;
    }

    if (typesModule.isArrayExpression(unwrapped)) {
        for (const elem of unwrapped.elements) {
            if (elem) {
                extractFromExpression(
                    typesModule.isSpreadElement(elem) ? elem.argument : elem,
                    out,
                    typesModule,
                );
            }
        }
        return;
    }

    if (typesModule.isConditionalExpression(unwrapped)) {
        extractFromExpression(unwrapped.consequent, out, typesModule);
        extractFromExpression(unwrapped.alternate, out, typesModule);
        return;
    }

    if (typesModule.isLogicalExpression(unwrapped)) {
        extractFromExpression(unwrapped.left, out, typesModule);
        extractFromExpression(unwrapped.right, out, typesModule);
        return;
    }

    if (typesModule.isSequenceExpression(unwrapped) && unwrapped.expressions.length > 0) {
        extractFromExpression(
            unwrapped.expressions[unwrapped.expressions.length - 1],
            out,
            typesModule,
        );
        return;
    }

    if (typesModule.isAssignmentExpression(unwrapped)) {
        extractFromExpression(unwrapped.right, out, typesModule);
        return;
    }

    if (typesModule.isNewExpression(unwrapped) && typesModule.isExpression(unwrapped.callee)) {
        // Singleton exports like `export const client = new ApiClient()`.
        const unwrappedCallee = unwrapExpression(unwrapped.callee, typesModule);
        if (typesModule.isIdentifier(unwrappedCallee)) {
            out.referencedIds.push(unwrappedCallee.name);
            out.spreadAliases.push(unwrappedCallee.name);
        } else if (typesModule.isClassExpression(unwrappedCallee)) {
            extractFromClass(unwrappedCallee, out, typesModule);
        } else if (
            typesModule.isMemberExpression(unwrappedCallee) ||
            typesModule.isOptionalMemberExpression(unwrappedCallee)
        ) {
            extractFromExpression(unwrappedCallee, out, typesModule);
        }
        return;
    }

    if (
        typesModule.isCallExpression(unwrapped) ||
        typesModule.isOptionalCallExpression(unwrapped)
    ) {
        let startArgIdx = 0;
        if (typesModule.isExpression(unwrapped.callee)) {
            const unwrappedCallee = unwrapExpression(unwrapped.callee, typesModule);
            if (
                typesModule.isCallExpression(unwrappedCallee) ||
                typesModule.isOptionalCallExpression(unwrappedCallee)
            ) {
                // Curried HOFs like `connect(mapState)(Component)`.
                extractFromExpression(unwrappedCallee, out, typesModule);
            } else if (
                typesModule.isMemberExpression(unwrappedCallee) ||
                typesModule.isOptionalMemberExpression(unwrappedCallee)
            ) {
                const calleeProp = getStaticPropertyName(
                    unwrappedCallee.property,
                    unwrappedCallee.computed,
                    typesModule,
                );
                const calleeObj = unwrapExpression(unwrappedCallee.object, typesModule);
                if (calleeProp === 'bind') {
                    // Extract the bound receiver and partial-application args, plus any direct
                    // function literal or function-bound identifier passed as the first argument
                    // to support custom `.bind(fn)` HOFs.
                    extractFromExpression(calleeObj, out, typesModule);
                    const firstArg = unwrapped.arguments[0];
                    if (firstArg && !typesModule.isSpreadElement(firstArg)) {
                        if (typesModule.isExpression(firstArg)) {
                            extractDirectFunctionTargets(
                                firstArg,
                                out.functions,
                                out.bindArgIds,
                                typesModule,
                            );
                        }
                        startArgIdx = 1;
                    }
                } else if (
                    typesModule.isCallExpression(calleeObj) ||
                    typesModule.isOptionalCallExpression(calleeObj)
                ) {
                    // Fluent chains like `router.get('/a', fnA).post('/b', fnB)`.
                    extractFromExpression(calleeObj, out, typesModule);
                }
            }
        }
        for (let i = startArgIdx; i < unwrapped.arguments.length; i++) {
            const arg = unwrapped.arguments[i];
            if (typesModule.isSpreadElement(arg)) {
                extractFromExpression(arg.argument, out, typesModule);
            } else if (typesModule.isExpression(arg)) {
                extractFromExpression(arg, out, typesModule);
            }
        }
    }
}

/**
 * Extracts public/protected methods and field functions from a class node for export seeding.
 * Constructors are included as graph seeds (even though the instrumentation pass never
 * instruments constructors) so private helpers called inside `constructor()` are reachable
 * at `depth >= 1`.
 */
function extractFromClass(
    classNode: t.Class,
    out: ExtractedFunctions,
    typesModule: BabelTypesModule,
): void {
    const pendingThisRefs: Array<{ propName: string | undefined; selfProp: string }> = [];
    for (const member of classNode.body.body) {
        if (isPrivateClassMember(member, typesModule)) {
            continue;
        }
        if (typesModule.isClassMethod(member)) {
            out.functions.push(member);
            const propName = getStaticPropertyName(member.key, member.computed, typesModule);
            if (propName !== undefined) {
                addMapList(out.members, propName, member);
            }
        } else if (
            (typesModule.isClassProperty(member) || typesModule.isClassAccessorProperty(member)) &&
            member.value
        ) {
            const sub = createExtracted();
            extractFromExpression(member.value, sub, typesModule);
            out.functions.push(...sub.functions);
            out.referencedIds.push(...sub.referencedIds);
            out.memberRefs.push(...sub.memberRefs);
            out.bindArgIds.push(...sub.bindArgIds);
            const propName = getStaticPropertyName(member.key, member.computed, typesModule);
            if (propName !== undefined) {
                for (const fn of sub.functions) {
                    addMapList(out.members, propName, fn);
                }
                for (const ref of sub.referencedIds) {
                    addMapList(out.memberAliases, propName, ref);
                }
                for (const mref of sub.memberRefs) {
                    addMapList(out.memberMemberRefs, propName, mref);
                }
                for (const id of sub.bindArgIds) {
                    addMapList(out.memberBindArgIds, propName, id);
                }
            }
            for (const selfProp of sub.thisMemberRefs) {
                pendingThisRefs.push({ propName, selfProp });
            }
        }
    }
    if (pendingThisRefs.length > 0) {
        const allMembers = new Map<string, ExtractedFunctions>();
        for (const member of classNode.body.body) {
            if (typesModule.isClassMethod(member) || typesModule.isClassPrivateMethod(member)) {
                const key = getStaticPropertyName(
                    member.key,
                    typesModule.isClassMethod(member) ? member.computed : false,
                    typesModule,
                );
                if (key !== undefined) {
                    const entry = allMembers.get(key) ?? createExtracted();
                    entry.functions.push(member);
                    allMembers.set(key, entry);
                }
            } else if (
                (typesModule.isClassProperty(member) ||
                    typesModule.isClassPrivateProperty(member) ||
                    typesModule.isClassAccessorProperty(member)) &&
                member.value
            ) {
                const key = getStaticPropertyName(
                    member.key,
                    typesModule.isClassPrivateProperty(member) ? false : member.computed,
                    typesModule,
                );
                if (key !== undefined) {
                    const entry = allMembers.get(key) ?? createExtracted();
                    extractFromExpression(member.value, entry, typesModule);
                    allMembers.set(key, entry);
                }
            }
        }
        for (const { propName, selfProp } of pendingThisRefs) {
            const seen = new Set<string>();
            const stack = [selfProp];
            while (stack.length > 0) {
                const currentProp = stack.pop()!;
                if (seen.has(currentProp)) {
                    continue;
                }
                seen.add(currentProp);
                const entry = allMembers.get(currentProp);
                if (!entry) {
                    continue;
                }
                out.functions.push(...entry.functions);
                out.referencedIds.push(...entry.referencedIds);
                out.memberRefs.push(...entry.memberRefs);
                out.bindArgIds.push(...entry.bindArgIds);
                if (propName !== undefined) {
                    for (const fn of entry.functions) {
                        addMapList(out.members, propName, fn);
                    }
                    for (const ref of entry.referencedIds) {
                        addMapList(out.memberAliases, propName, ref);
                    }
                    for (const mref of entry.memberRefs) {
                        addMapList(out.memberMemberRefs, propName, mref);
                    }
                    for (const id of entry.bindArgIds) {
                        addMapList(out.memberBindArgIds, propName, id);
                    }
                }
                for (const nextProp of entry.thisMemberRefs) {
                    stack.push(nextProp);
                }
            }
        }
    }
}

function collectPatternIdentifiers(
    pattern: t.Node,
    out: string[],
    typesModule: BabelTypesModule,
): void {
    if (typesModule.isIdentifier(pattern)) {
        out.push(pattern.name);
    } else if (typesModule.isAssignmentPattern(pattern)) {
        collectPatternIdentifiers(pattern.left, out, typesModule);
    } else if (typesModule.isRestElement(pattern)) {
        collectPatternIdentifiers(pattern.argument, out, typesModule);
    } else if (typesModule.isArrayPattern(pattern)) {
        for (const elem of pattern.elements) {
            if (elem) {
                collectPatternIdentifiers(elem, out, typesModule);
            }
        }
    } else if (typesModule.isObjectPattern(pattern)) {
        for (const prop of pattern.properties) {
            collectPatternIdentifiers(
                typesModule.isRestElement(prop) ? prop.argument : prop.value,
                out,
                typesModule,
            );
        }
    }
}

/**
 * Shared extractor for `VariableDeclarator` binding patterns (`const x = init`,
 * `const { a, b: alias = fallback, ...rest } = init`, `const [a] = init`).
 * Ensures object destructuring selects only the bound property keys instead of
 * leaking unpicked sibling functions.
 */
function extractDeclaratorBindings(
    id: t.LVal,
    init: t.Expression,
    typesModule: BabelTypesModule,
): Array<{ name: string; extracted: ExtractedFunctions }> {
    const unwrappedInit = unwrapExpression(init, typesModule);
    const sub = createExtracted();
    extractFromExpression(unwrappedInit, sub, typesModule);

    if (typesModule.isIdentifier(id)) {
        extractDirectFunctionTargets(
            unwrappedInit,
            sub.directFunctions,
            sub.directAliases,
            typesModule,
        );
        return [{ name: id.name, extracted: sub }];
    }

    if (typesModule.isObjectPattern(id)) {
        const results: Array<{ name: string; extracted: ExtractedFunctions }> = [];
        const initIsObject = typesModule.isObjectExpression(unwrappedInit);
        const initIsIdentifier = typesModule.isIdentifier(unwrappedInit);

        for (const prop of id.properties) {
            if (typesModule.isRestElement(prop)) {
                const restNames: string[] = [];
                collectPatternIdentifiers(prop.argument, restNames, typesModule);
                for (const name of restNames) {
                    results.push({ name, extracted: sub });
                }
                continue;
            }

            const keyName = getStaticPropertyName(prop.key, prop.computed, typesModule);
            let boundName: string | undefined;
            let defaultExpr: t.Expression | undefined;
            if (typesModule.isIdentifier(prop.value)) {
                boundName = prop.value.name;
            } else if (
                typesModule.isAssignmentPattern(prop.value) &&
                typesModule.isIdentifier(prop.value.left)
            ) {
                boundName = prop.value.left.name;
                defaultExpr = prop.value.right;
            }

            if (boundName !== undefined && keyName !== undefined) {
                const picked = createExtracted();
                if (initIsObject) {
                    pickPropertyFromExtracted(sub, keyName, picked);
                } else if (initIsIdentifier) {
                    const ref = { objectName: unwrappedInit.name, propName: keyName };
                    picked.memberRefs.push(ref);
                    picked.directMemberAliases.push(ref);
                } else {
                    mergeExtracted(picked, sub);
                }
                if (defaultExpr) {
                    extractFromExpression(defaultExpr, picked, typesModule);
                }
                results.push({ name: boundName, extracted: picked });
            } else {
                const fallbackNames: string[] = [];
                collectPatternIdentifiers(prop.value, fallbackNames, typesModule);
                for (const name of fallbackNames) {
                    results.push({ name, extracted: sub });
                }
            }
        }
        return results;
    }

    const boundNames: string[] = [];
    collectPatternIdentifiers(id, boundNames, typesModule);
    return boundNames.map((name) => ({ name, extracted: sub }));
}

function registerExtractedIntoNameTable(
    table: ScopeNameTable,
    name: string,
    sub: ExtractedFunctions,
): void {
    table.declaredNames.add(name);
    for (const fn of sub.functions) {
        addMapList(table.fns, name, fn);
    }
    for (const ref of sub.referencedIds) {
        addMapList(table.aliases, name, ref);
    }
    for (const mref of sub.memberRefs) {
        addMapList(table.memberRefs, name, mref);
    }
    for (const mref of sub.directMemberAliases) {
        addMapList(table.directMemberAliases, name, mref);
    }
    for (const spread of sub.spreadAliases) {
        addMapList(table.spreadAliases, name, spread);
    }
    for (const fn of sub.directFunctions) {
        addMapList(table.directFns, name, fn);
    }
    for (const alias of sub.directAliases) {
        addMapList(table.directAliases, name, alias);
    }
    for (const id of sub.bindArgIds) {
        addMapList(table.bindArgIds, name, id);
    }
    for (const [prop, fns] of sub.members) {
        for (const fn of fns) {
            addNestedMapList(table.members, name, prop, fn);
        }
    }
    for (const [prop, aliases] of sub.memberAliases) {
        for (const alias of aliases) {
            addNestedMapList(table.memberAliases, name, prop, alias);
        }
    }
    for (const [prop, mrefs] of sub.memberMemberRefs) {
        for (const mref of mrefs) {
            addNestedMapList(table.memberMemberRefs, name, prop, mref);
        }
    }
    for (const [prop, ids] of sub.memberBindArgIds) {
        for (const id of ids) {
            addNestedMapList(table.memberBindArgIds, name, prop, id);
        }
    }
}

function registerDeclarationIntoTable(
    decl: t.Declaration,
    table: ScopeNameTable,
    typesModule: BabelTypesModule,
): string[] {
    if (typesModule.isFunctionDeclaration(decl) && decl.id) {
        table.declaredNames.add(decl.id.name);
        addMapList(table.fns, decl.id.name, decl);
        addMapList(table.directFns, decl.id.name, decl);
        return [decl.id.name];
    }
    if (typesModule.isClassDeclaration(decl) && decl.id) {
        const sub = createExtracted();
        extractFromClass(decl, sub, typesModule);
        registerExtractedIntoNameTable(table, decl.id.name, sub);
        return [decl.id.name];
    }
    if (typesModule.isVariableDeclaration(decl)) {
        const declared: string[] = [];
        for (const declarator of decl.declarations) {
            if (!declarator.init) {
                const names: string[] = [];
                collectPatternIdentifiers(declarator.id, names, typesModule);
                for (const name of names) {
                    table.declaredNames.add(name);
                    declared.push(name);
                }
                continue;
            }
            const entries = extractDeclaratorBindings(declarator.id, declarator.init, typesModule);
            for (const { name, extracted } of entries) {
                registerExtractedIntoNameTable(table, name, extracted);
                declared.push(name);
            }
        }
        return declared;
    }
    if (
        typesModule.isTSModuleDeclaration(decl) &&
        !decl.declare &&
        typesModule.isIdentifier(decl.id)
    ) {
        const sub = createExtracted();
        extractFromTSNamespace(decl, sub, typesModule);
        registerExtractedIntoNameTable(table, decl.id.name, sub);
        return [decl.id.name];
    }
    return [];
}

function registerAssignmentStatementIntoTable(
    stmt: t.Statement,
    table: ScopeNameTable,
    typesModule: BabelTypesModule,
): void {
    if (!typesModule.isExpressionStatement(stmt)) {
        return;
    }
    const expr = unwrapExpression(stmt.expression, typesModule);
    if (!typesModule.isAssignmentExpression(expr) || expr.operator !== '=') {
        return;
    }

    const left = expr.left;
    if (typesModule.isIdentifier(left) && table.declaredNames.has(left.name)) {
        const sub = createExtracted();
        extractFromExpression(expr.right, sub, typesModule);
        extractDirectFunctionTargets(
            expr.right,
            sub.directFunctions,
            sub.directAliases,
            typesModule,
        );
        registerExtractedIntoNameTable(table, left.name, sub);
    } else if (
        typesModule.isMemberExpression(left) &&
        typesModule.isIdentifier(left.object) &&
        table.declaredNames.has(left.object.name)
    ) {
        const targetName = left.object.name;
        const sub = createExtracted();
        extractFromExpression(expr.right, sub, typesModule);
        const propName = getStaticPropertyName(left.property, left.computed, typesModule);
        if (propName !== undefined) {
            for (const fn of sub.functions) {
                addNestedMapList(table.members, targetName, propName, fn);
            }
            for (const ref of sub.referencedIds) {
                addNestedMapList(table.memberAliases, targetName, propName, ref);
            }
            for (const mref of sub.memberRefs) {
                addNestedMapList(table.memberMemberRefs, targetName, propName, mref);
            }
            for (const id of sub.bindArgIds) {
                addNestedMapList(table.memberBindArgIds, targetName, propName, id);
            }
        } else {
            registerExtractedIntoNameTable(table, targetName, sub);
        }
    }
}

interface ResolvedNameResult {
    functions: t.Function[];
    unresolvedIds: string[];
    unresolvedMemberRefs: MemberRef[];
    unresolvedBindArgIds: string[];
}

function resolveDirectNamesFromTable(
    table: ScopeNameTable,
    names: readonly string[],
    out: ResolvedNameResult,
    visited: Set<string>,
): void {
    const worklist: string[] = [...names];
    while (worklist.length > 0) {
        const name = worklist.pop();
        if (name === undefined) {
            continue;
        }
        const key = `did:${name}`;
        if (visited.has(key)) {
            continue;
        }
        visited.add(key);
        if (!table.declaredNames.has(name)) {
            out.unresolvedBindArgIds.push(name);
            continue;
        }
        const fns = table.directFns.get(name);
        if (fns) {
            out.functions.push(...fns);
        }
        const aliases = table.directAliases.get(name);
        if (aliases) {
            for (const alias of aliases) {
                worklist.push(alias);
            }
        }
    }
}

function resolveNameFromTable(
    table: ScopeNameTable,
    name: string,
    out: ResolvedNameResult,
    visited: Set<string>,
): void {
    const key = `id:${name}`;
    if (visited.has(key)) {
        return;
    }
    visited.add(key);

    if (!table.declaredNames.has(name)) {
        out.unresolvedIds.push(name);
        return;
    }

    const fns = table.fns.get(name);
    if (fns) {
        out.functions.push(...fns);
    }
    const members = table.members.get(name);
    if (members) {
        for (const propFns of members.values()) {
            out.functions.push(...propFns);
        }
    }
    const memberAliases = table.memberAliases.get(name);
    if (memberAliases) {
        for (const aliases of memberAliases.values()) {
            for (const alias of aliases) {
                resolveNameFromTable(table, alias, out, visited);
            }
        }
    }
    const memberMemberRefs = table.memberMemberRefs.get(name);
    if (memberMemberRefs) {
        for (const mrefs of memberMemberRefs.values()) {
            for (const mref of mrefs) {
                resolveMemberRefFromTable(table, mref.objectName, mref.propName, out, visited);
            }
        }
    }
    const aliases = table.aliases.get(name);
    if (aliases) {
        for (const alias of aliases) {
            resolveNameFromTable(table, alias, out, visited);
        }
    }
    const mrefs = table.memberRefs.get(name);
    if (mrefs) {
        for (const mref of mrefs) {
            resolveMemberRefFromTable(table, mref.objectName, mref.propName, out, visited);
        }
    }
    const bindIds = table.bindArgIds.get(name);
    if (bindIds) {
        resolveDirectNamesFromTable(table, bindIds, out, visited);
    }
    const memberBindIds = table.memberBindArgIds.get(name);
    if (memberBindIds) {
        for (const ids of memberBindIds.values()) {
            resolveDirectNamesFromTable(table, ids, out, visited);
        }
    }
}

function collectMemberTargetAliasesFromTable(
    table: ScopeNameTable,
    objectName: string,
    propName: string,
    out: Set<string>,
    visited: Set<string>,
): void {
    const key = `mta:${objectName}.${propName}`;
    if (visited.has(key) || !table.declaredNames.has(objectName)) {
        return;
    }
    visited.add(key);

    const directAliases = table.memberAliases.get(objectName)?.get(propName);
    if (directAliases) {
        for (const alias of directAliases) {
            out.add(alias);
        }
    }
    const nestedMrefs = table.memberMemberRefs.get(objectName)?.get(propName);
    if (nestedMrefs) {
        for (const mref of nestedMrefs) {
            collectMemberTargetAliasesFromTable(
                table,
                mref.objectName,
                mref.propName,
                out,
                visited,
            );
        }
    }
    const spreadAliases = table.spreadAliases.get(objectName);
    if (spreadAliases) {
        for (const spreadTarget of spreadAliases) {
            collectMemberTargetAliasesFromTable(table, spreadTarget, propName, out, visited);
        }
    }
}

function resolveMemberRefFromTable(
    table: ScopeNameTable,
    objectName: string,
    propName: string,
    out: ResolvedNameResult,
    visited: Set<string>,
): void {
    const key = `mem:${objectName}.${propName}`;
    if (visited.has(key)) {
        return;
    }
    visited.add(key);

    if (!table.declaredNames.has(objectName)) {
        out.unresolvedMemberRefs.push({ objectName, propName });
        return;
    }

    const propFns = table.members.get(objectName)?.get(propName);
    if (propFns) {
        out.functions.push(...propFns);
    }
    const propAliases = table.memberAliases.get(objectName)?.get(propName);
    if (propAliases) {
        for (const alias of propAliases) {
            resolveNameFromTable(table, alias, out, visited);
        }
    }
    const propMemberRefs = table.memberMemberRefs.get(objectName)?.get(propName);
    if (propMemberRefs) {
        for (const mref of propMemberRefs) {
            resolveMemberRefFromTable(table, mref.objectName, mref.propName, out, visited);
        }
    }
    const spreadAliases = table.spreadAliases.get(objectName);
    if (spreadAliases) {
        for (const spreadTarget of spreadAliases) {
            resolveMemberRefFromTable(table, spreadTarget, propName, out, visited);
        }
    }
    const propBindIds = table.memberBindArgIds.get(objectName)?.get(propName);
    if (propBindIds) {
        resolveDirectNamesFromTable(table, propBindIds, out, visited);
    }
    // Follow member-aliased or destructured sub-objects (`const s = api.sub; export const run = s.run`).
    const objectMrefs = table.directMemberAliases.get(objectName);
    if (objectMrefs) {
        for (const mref of objectMrefs) {
            const targetObjects = new Set<string>();
            collectMemberTargetAliasesFromTable(
                table,
                mref.objectName,
                mref.propName,
                targetObjects,
                new Set(),
            );
            if (targetObjects.size > 0) {
                for (const targetObj of targetObjects) {
                    resolveMemberRefFromTable(table, targetObj, propName, out, visited);
                }
            } else {
                resolveMemberRefFromTable(table, mref.objectName, mref.propName, out, visited);
            }
        }
    }
}

/**
 * Extracts functions exported from a TypeScript `namespace Foo { export ... }`
 * (including dotted nested namespaces `namespace A.B { ... }`). Resolves namespace-local
 * aliases before propagating unresolved names outward and populates `out.members`
 * under each exported member name.
 */
function extractFromTSNamespace(
    nsDecl: t.TSModuleDeclaration,
    out: ExtractedFunctions,
    typesModule: BabelTypesModule,
): void {
    if (nsDecl.declare) {
        return;
    }

    let body: t.TSModuleBlock | t.TSModuleDeclaration = nsDecl.body;
    while (typesModule.isTSModuleDeclaration(body)) {
        if (body.declare) {
            return;
        }
        body = body.body;
    }

    if (!typesModule.isTSModuleBlock(body)) {
        return;
    }

    const table = createScopeNameTable();
    const exportedBindings: Array<{ localName: string; exportedName: string }> = [];

    for (const stmt of body.body) {
        if (typesModule.isExportNamedDeclaration(stmt)) {
            if (stmt.source || stmt.exportKind === 'type') {
                continue;
            }
            if (stmt.declaration) {
                const names = registerDeclarationIntoTable(stmt.declaration, table, typesModule);
                for (const name of names) {
                    exportedBindings.push({ localName: name, exportedName: name });
                }
            }
            for (const spec of stmt.specifiers) {
                if (typesModule.isExportSpecifier(spec) && spec.exportKind !== 'type') {
                    const exportedName = typesModule.isIdentifier(spec.exported)
                        ? spec.exported.name
                        : spec.exported.value;
                    exportedBindings.push({ localName: spec.local.name, exportedName });
                }
            }
        } else if (typesModule.isDeclaration(stmt)) {
            registerDeclarationIntoTable(stmt, table, typesModule);
        } else {
            registerAssignmentStatementIntoTable(stmt, table, typesModule);
        }
    }

    for (const { localName, exportedName } of exportedBindings) {
        const resolved: ResolvedNameResult = {
            functions: [],
            unresolvedIds: [],
            unresolvedMemberRefs: [],
            unresolvedBindArgIds: [],
        };
        resolveNameFromTable(table, localName, resolved, new Set());
        for (const fn of resolved.functions) {
            out.functions.push(fn);
            addMapList(out.members, exportedName, fn);
        }
        for (const ref of resolved.unresolvedIds) {
            out.referencedIds.push(ref);
            addMapList(out.memberAliases, exportedName, ref);
        }
        for (const mref of resolved.unresolvedMemberRefs) {
            out.memberRefs.push(mref);
            addMapList(out.memberMemberRefs, exportedName, mref);
        }
        for (const id of resolved.unresolvedBindArgIds) {
            out.bindArgIds.push(id);
            addMapList(out.memberBindArgIds, exportedName, id);
        }
    }
}

function isCjsExportsTarget(
    expr: t.Node,
    shadowedCjs: Set<string>,
    typesModule: BabelTypesModule,
): boolean {
    if (typesModule.isIdentifier(expr, { name: 'exports' }) && !shadowedCjs.has('exports')) {
        return true;
    }
    return (
        typesModule.isMemberExpression(expr) &&
        !expr.computed &&
        typesModule.isIdentifier(expr.object, { name: 'module' }) &&
        !shadowedCjs.has('module') &&
        typesModule.isIdentifier(expr.property, { name: 'exports' })
    );
}

function isCjsExportAssignmentLeft(
    left: t.Node,
    shadowedCjs: Set<string>,
    typesModule: BabelTypesModule,
): boolean {
    return (
        isCjsExportsTarget(left, shadowedCjs, typesModule) ||
        (typesModule.isMemberExpression(left) &&
            isCjsExportsTarget(left.object, shadowedCjs, typesModule))
    );
}

function collectCjsFromAssignmentChain(
    expr: t.Expression,
    shadowedCjs: Set<string>,
    results: t.Expression[],
    typesModule: BabelTypesModule,
): void {
    let current = unwrapExpression(expr, typesModule);
    while (typesModule.isAssignmentExpression(current) && current.operator === '=') {
        if (isCjsExportAssignmentLeft(current.left, shadowedCjs, typesModule)) {
            results.push(current.right);
        }
        current = unwrapExpression(current.right, typesModule);
    }
}

/**
 * Extracts exported expressions from CommonJS statements:
 * `module.exports = expr`, `module.exports.x = expr`, `exports.x = expr`,
 * `var _default = exports.default = expr`, and `Object.assign(exports | module.exports, ...)`.
 */
function collectCjsExportExpressions(
    stmt: t.Statement,
    shadowedCjs: Set<string>,
    results: t.Expression[],
    typesModule: BabelTypesModule,
): void {
    if (typesModule.isVariableDeclaration(stmt)) {
        for (const declarator of stmt.declarations) {
            if (declarator.init) {
                collectCjsFromAssignmentChain(declarator.init, shadowedCjs, results, typesModule);
            }
        }
        return;
    }

    if (!typesModule.isExpressionStatement(stmt)) {
        return;
    }

    const expr = unwrapExpression(stmt.expression, typesModule);
    if (typesModule.isAssignmentExpression(expr) && expr.operator === '=') {
        collectCjsFromAssignmentChain(expr, shadowedCjs, results, typesModule);
        return;
    }

    if (
        typesModule.isCallExpression(expr) &&
        typesModule.isMemberExpression(expr.callee) &&
        !expr.callee.computed &&
        typesModule.isIdentifier(expr.callee.object, { name: 'Object' }) &&
        !shadowedCjs.has('Object') &&
        typesModule.isIdentifier(expr.callee.property, { name: 'assign' }) &&
        expr.arguments.length >= 2 &&
        isCjsExportsTarget(expr.arguments[0], shadowedCjs, typesModule)
    ) {
        for (let i = 1; i < expr.arguments.length; i++) {
            const arg = expr.arguments[i];
            if (typesModule.isSpreadElement(arg)) {
                results.push(arg.argument);
            } else if (typesModule.isExpression(arg)) {
                results.push(arg);
            }
        }
    }
}

function collectDeclaredNamesFromStatement(
    stmt: t.Statement,
    out: Set<string>,
    typesModule: BabelTypesModule,
): void {
    if (typesModule.isImportDeclaration(stmt)) {
        if (stmt.importKind === 'type' || stmt.importKind === 'typeof') {
            return;
        }
        for (const spec of stmt.specifiers) {
            if (
                typesModule.isImportSpecifier(spec) &&
                (spec.importKind === 'type' || spec.importKind === 'typeof')
            ) {
                continue;
            }
            out.add(spec.local.name);
        }
        return;
    }
    const target =
        typesModule.isExportNamedDeclaration(stmt) || typesModule.isExportDefaultDeclaration(stmt)
            ? stmt.declaration
            : stmt;
    if (!target) {
        return;
    }
    if (typesModule.isVariableDeclaration(target)) {
        for (const decl of target.declarations) {
            const names: string[] = [];
            collectPatternIdentifiers(decl.id, names, typesModule);
            for (const name of names) {
                out.add(name);
            }
        }
    } else if (
        (typesModule.isFunctionDeclaration(target) ||
            typesModule.isClassDeclaration(target) ||
            (typesModule.isTSModuleDeclaration(target) && !target.declare)) &&
        typesModule.isIdentifier(target.id)
    ) {
        out.add(target.id.name);
    }
}

/**
 * Pure top-level AST pass that collects depth-0 exported functions without traversing
 * into function bodies.
 */
function collectDepthZeroExports(ast: t.File, typesModule: BabelTypesModule): Set<t.Function> {
    const body = ast.program.body;
    const table = createScopeNameTable();
    const directExports = createExtracted();
    const exportedNames = new Set<string>();

    for (const stmt of body) {
        collectDeclaredNamesFromStatement(stmt, table.declaredNames, typesModule);
    }

    const shadowedCjs = new Set<string>();
    for (const name of ['module', 'exports', 'Object']) {
        if (table.declaredNames.has(name)) {
            shadowedCjs.add(name);
        }
    }

    for (const stmt of body) {
        if (typesModule.isExportNamedDeclaration(stmt)) {
            if (stmt.source || stmt.exportKind === 'type') {
                continue;
            }
            if (stmt.declaration) {
                const names = registerDeclarationIntoTable(stmt.declaration, table, typesModule);
                for (const name of names) {
                    exportedNames.add(name);
                }
            }
            for (const spec of stmt.specifiers) {
                if (typesModule.isExportSpecifier(spec) && spec.exportKind !== 'type') {
                    exportedNames.add(spec.local.name);
                }
            }
            continue;
        }

        if (typesModule.isExportDefaultDeclaration(stmt)) {
            const decl = stmt.declaration;
            if (typesModule.isFunctionDeclaration(decl)) {
                directExports.functions.push(decl);
                if (decl.id) {
                    addMapList(table.fns, decl.id.name, decl);
                    addMapList(table.directFns, decl.id.name, decl);
                    exportedNames.add(decl.id.name);
                }
            } else if (typesModule.isClassDeclaration(decl)) {
                if (decl.id) {
                    const sub = createExtracted();
                    extractFromClass(decl, sub, typesModule);
                    registerExtractedIntoNameTable(table, decl.id.name, sub);
                    exportedNames.add(decl.id.name);
                } else {
                    extractFromClass(decl, directExports, typesModule);
                }
            } else if (typesModule.isExpression(decl)) {
                extractFromExpression(decl, directExports, typesModule);
            }
            continue;
        }

        if (typesModule.isTSExportAssignment(stmt)) {
            extractFromExpression(stmt.expression, directExports, typesModule);
            continue;
        }

        const cjsExports: t.Expression[] = [];
        collectCjsExportExpressions(stmt, shadowedCjs, cjsExports, typesModule);
        for (const cjsExpr of cjsExports) {
            extractFromExpression(cjsExpr, directExports, typesModule);
        }

        if (typesModule.isDeclaration(stmt)) {
            registerDeclarationIntoTable(stmt, table, typesModule);
        } else if (cjsExports.length === 0) {
            registerAssignmentStatementIntoTable(stmt, table, typesModule);
        }
    }

    const resolved: ResolvedNameResult = {
        functions: [...directExports.functions],
        unresolvedIds: [],
        unresolvedMemberRefs: [],
        unresolvedBindArgIds: [],
    };
    const visited = new Set<string>();
    for (const name of exportedNames) {
        resolveNameFromTable(table, name, resolved, visited);
    }
    for (const ref of directExports.referencedIds) {
        resolveNameFromTable(table, ref, resolved, visited);
    }
    for (const mref of directExports.memberRefs) {
        resolveMemberRefFromTable(table, mref.objectName, mref.propName, resolved, visited);
    }
    if (directExports.bindArgIds.length > 0) {
        resolveDirectNamesFromTable(table, directExports.bindArgIds, resolved, visited);
    }

    return new Set(resolved.functions);
}

function hasTSNamespaceInProgram(
    stmts: readonly t.Statement[],
    typesModule: BabelTypesModule,
): boolean {
    for (const stmt of stmts) {
        if (typesModule.isTSModuleDeclaration(stmt) && !stmt.declare) {
            return true;
        }
        if (
            typesModule.isExportNamedDeclaration(stmt) &&
            stmt.declaration &&
            typesModule.isTSModuleDeclaration(stmt.declaration) &&
            !stmt.declaration.declare
        ) {
            return true;
        }
    }
    return false;
}

/**
 * Returns true if `path` sits inside a TypeScript type-only subtree (stopping at
 * `enclosingFn`), so erased type references do not create runtime reachability edges.
 */
function isInTypeOnlyContext(
    path: BabelPath,
    enclosingFn: t.Function,
    typesModule: BabelTypesModule,
): boolean {
    let cur: BabelPath | null = path.parentPath;
    while (cur && cur.node !== enclosingFn) {
        const node = cur.node;
        if (
            typesModule.isTSType(node) ||
            typesModule.isTSTypeAnnotation(node) ||
            typesModule.isTSTypeParameterDeclaration(node) ||
            typesModule.isTSTypeParameterInstantiation(node) ||
            typesModule.isTSInterfaceDeclaration(node) ||
            typesModule.isTSTypeAliasDeclaration(node) ||
            typesModule.isTSExpressionWithTypeArguments(node)
        ) {
            return true;
        }
        cur = cur.parentPath;
    }
    return false;
}

/**
 * Resolves the lexical `this` owner (enclosing class or object literal) for a function
 * node by walking `path.parentPath` upward.
 */
function resolveThisOwner(
    path: BabelPath<t.Function>,
    fnOwnerMap: Map<t.Function, ThisOwner | undefined>,
    typesModule: BabelTypesModule,
): ThisOwner | undefined {
    const node = path.node;

    if (typesModule.isClassMethod(node) || typesModule.isClassPrivateMethod(node)) {
        const classNode = path.parentPath?.parentPath?.node;
        return classNode && typesModule.isClass(classNode)
            ? { kind: 'class', node: classNode }
            : undefined;
    }

    if (typesModule.isObjectMethod(node)) {
        const objNode = path.parentPath?.node;
        return objNode && typesModule.isObjectExpression(objNode)
            ? { kind: 'object', node: objNode }
            : undefined;
    }

    if (typesModule.isArrowFunctionExpression(node)) {
        let cur: BabelPath | null = path.parentPath;
        while (cur) {
            if (typesModule.isFunction(cur.node)) {
                return fnOwnerMap.get(cur.node);
            }
            if (
                typesModule.isClassProperty(cur.node) ||
                typesModule.isClassPrivateProperty(cur.node) ||
                typesModule.isClassAccessorProperty(cur.node) ||
                typesModule.isStaticBlock(cur.node)
            ) {
                const classNode = cur.parentPath?.parentPath?.node;
                return classNode && typesModule.isClass(classNode)
                    ? { kind: 'class', node: classNode }
                    : undefined;
            }
            cur = cur.parentPath;
        }
        return undefined;
    }

    if (typesModule.isFunctionExpression(node)) {
        let prev: t.Node = node;
        let cur: BabelPath | null = path.parentPath;
        while (cur) {
            if (typesModule.isFunction(cur.node)) {
                return undefined;
            }
            if (
                typesModule.isObjectProperty(cur.node) &&
                cur.node.value === prev &&
                cur.parent &&
                typesModule.isObjectExpression(cur.parent)
            ) {
                return { kind: 'object', node: cur.parent };
            }
            if (
                typesModule.isClassProperty(cur.node) ||
                typesModule.isClassPrivateProperty(cur.node) ||
                typesModule.isClassAccessorProperty(cur.node)
            ) {
                const classNode = cur.parentPath?.parentPath?.node;
                return classNode && typesModule.isClass(classNode)
                    ? { kind: 'class', node: classNode }
                    : undefined;
            }
            if (
                typesModule.isCallExpression(cur.node) ||
                typesModule.isOptionalCallExpression(cur.node) ||
                typesModule.isTSAsExpression(cur.node) ||
                typesModule.isTSTypeAssertion(cur.node) ||
                typesModule.isTSNonNullExpression(cur.node) ||
                typesModule.isTSSatisfiesExpression(cur.node) ||
                typesModule.isParenthesizedExpression(cur.node)
            ) {
                prev = cur.node;
                cur = cur.parentPath;
                continue;
            }
            break;
        }
    }

    return undefined;
}

/**
 * Computes the set of AST Function nodes reachable from module exports within `maxDepth`
 * intra-module static call/reference/JSX/lexical-nesting hops.
 *
 * - `maxDepth === 0`: pure top-level AST walk; does not traverse into function bodies.
 * - `maxDepth > 0`: runs a single read-only Babel traverse to record lexical bindings,
 *   class/object members, `this`/`super` references, identifier/JSX references, and
 *   lexical children, then runs BFS up to `maxDepth`.
 */
export function collectExportedReachableFunctions(
    ast: t.File,
    maxDepth: number,
    traverseFn: TraverseFn,
    typesModule: BabelTypesModule,
): Set<t.Function> {
    const seeds = collectDepthZeroExports(ast, typesModule);

    if (maxDepth === 0 || seeds.size === 0) {
        return seeds;
    }

    // Lexical binding -> functions / aliases / member buckets.
    const bindingFns = new Map<BabelBinding, Set<t.Function>>();
    const bindingAliases = new Map<BabelBinding, Set<BabelBinding>>();
    const bindingMemberRefAliases = new Map<BabelBinding, BindingMemberRef[]>();
    const bindingDirectMemberAliases = new Map<BabelBinding, BindingMemberRef[]>();
    const bindingSpreadAliases = new Map<BabelBinding, Set<BabelBinding>>();
    const bindingBuckets = new Map<BabelBinding, MemberBucket>();
    const bindingDirectFns = new Map<BabelBinding, Set<t.Function>>();
    const bindingDirectAliases = new Map<BabelBinding, Set<BabelBinding>>();
    const bindingBindArgAliases = new Map<BabelBinding, Set<BabelBinding>>();

    // Class & object member tables.
    const classBuckets = new Map<t.Class, MemberBucket>();
    const classByBinding = new Map<BabelBinding, t.Class>();
    const classSuperBinding = new Map<t.Class, BabelBinding>();
    const objectMembersByObj = new Map<t.ObjectExpression, ObjectMemberInfo>();
    const objectBindingByObj = new Map<t.ObjectExpression, BabelBinding>();

    // Fallback for non-ambient `TSModuleDeclaration`, because `@babel/traverse` does
    // not register scope bindings for `TSModuleDeclaration`.
    const fileHasTSNamespace = hasTSNamespaceInProgram(ast.program.body, typesModule);
    const tsNamespacesByName = new Map<
        string,
        { extracted: ExtractedFunctions; scope: BabelPath['scope'] }
    >();

    const edges = new Map<t.Function, Set<t.Function>>();
    const bindingRefs: Array<{
        fromFn: t.Function;
        binding: BabelBinding;
        propName: string | undefined;
        directFnOnly?: boolean;
    }> = [];
    const namespaceRefs: Array<{
        fromFn: t.Function;
        nsName: string;
        propName: string | undefined;
    }> = [];
    const thisRefs: Array<{
        fromFn: t.Function;
        owner: ThisOwner;
        propName: string;
        superOnly: boolean;
    }> = [];

    const fnStack: Array<{ node: t.Function; thisOwner: ThisOwner | undefined }> = [];
    const fnOwnerMap = new Map<t.Function, ThisOwner | undefined>();

    const getOrCreateBindingBucket = (binding: BabelBinding): MemberBucket => {
        let bucket = bindingBuckets.get(binding);
        if (!bucket) {
            bucket = createMemberBucket();
            bindingBuckets.set(binding, bucket);
        }
        return bucket;
    };

    const recordMemberIntoBucket = (
        bucket: MemberBucket,
        propName: string,
        sub: ExtractedFunctions,
        scope: BabelPath['scope'],
    ) => {
        for (const fn of sub.functions) {
            addMapList(bucket.fns, propName, fn);
        }
        for (const refName of sub.referencedIds) {
            const target = scope.getBinding(refName);
            if (target && target.kind !== 'module') {
                addMapSet(bucket.aliases, propName, target);
            }
        }
        for (const mref of sub.memberRefs) {
            const target = scope.getBinding(mref.objectName);
            if (target && target.kind !== 'module') {
                addMapList(bucket.memberRefs, propName, {
                    binding: target,
                    propName: mref.propName,
                });
            }
        }
        for (const selfProp of sub.thisMemberRefs) {
            addMapSet(bucket.thisAliases, propName, selfProp);
        }
        for (const id of sub.bindArgIds) {
            const target = scope.getBinding(id);
            if (target && target.kind !== 'module') {
                addMapSet(bucket.bindArgAliases, propName, target);
            }
        }
    };

    const registerExtractedForBinding = (
        binding: BabelBinding,
        sub: ExtractedFunctions,
        scope: BabelPath['scope'],
    ) => {
        for (const fn of sub.functions) {
            addMapSet(bindingFns, binding, fn);
        }
        for (const refName of sub.referencedIds) {
            const target = scope.getBinding(refName);
            if (target && target.kind !== 'module') {
                addMapSet(bindingAliases, binding, target);
            }
        }
        for (const mref of sub.memberRefs) {
            const target = scope.getBinding(mref.objectName);
            if (target && target.kind !== 'module') {
                addMapList(bindingMemberRefAliases, binding, {
                    binding: target,
                    propName: mref.propName,
                });
            }
        }
        for (const mref of sub.directMemberAliases) {
            const target = scope.getBinding(mref.objectName);
            if (target && target.kind !== 'module') {
                addMapList(bindingDirectMemberAliases, binding, {
                    binding: target,
                    propName: mref.propName,
                });
            }
        }
        for (const spreadName of sub.spreadAliases) {
            const target = scope.getBinding(spreadName);
            if (target && target.kind !== 'module') {
                addMapSet(bindingSpreadAliases, binding, target);
            }
        }
        for (const fn of sub.directFunctions) {
            addMapSet(bindingDirectFns, binding, fn);
        }
        for (const refName of sub.directAliases) {
            const target = scope.getBinding(refName);
            if (target && target.kind !== 'module') {
                addMapSet(bindingDirectAliases, binding, target);
            }
        }
        for (const id of sub.bindArgIds) {
            const target = scope.getBinding(id);
            if (target && target.kind !== 'module') {
                addMapSet(bindingBindArgAliases, binding, target);
            }
        }
        if (
            sub.members.size > 0 ||
            sub.memberAliases.size > 0 ||
            sub.memberMemberRefs.size > 0 ||
            sub.memberBindArgIds.size > 0
        ) {
            const bucket = getOrCreateBindingBucket(binding);
            for (const [prop, fns] of sub.members) {
                for (const fn of fns) {
                    addMapList(bucket.fns, prop, fn);
                }
            }
            for (const [prop, aliases] of sub.memberAliases) {
                for (const refName of aliases) {
                    const target = scope.getBinding(refName);
                    if (target && target.kind !== 'module') {
                        addMapSet(bucket.aliases, prop, target);
                    }
                }
            }
            for (const [prop, mrefs] of sub.memberMemberRefs) {
                for (const mref of mrefs) {
                    const target = scope.getBinding(mref.objectName);
                    if (target && target.kind !== 'module') {
                        addMapList(bucket.memberRefs, prop, {
                            binding: target,
                            propName: mref.propName,
                        });
                    }
                }
            }
            for (const [prop, ids] of sub.memberBindArgIds) {
                for (const id of ids) {
                    const target = scope.getBinding(id);
                    if (target && target.kind !== 'module') {
                        addMapSet(bucket.bindArgAliases, prop, target);
                    }
                }
            }
        }
    };

    const recordScopedRef = (
        name: string,
        propName: string | undefined,
        scope: BabelPath['scope'],
        fromFn: t.Function,
    ) => {
        const binding = scope.getBinding(name);
        if (binding) {
            if (binding.kind !== 'module') {
                bindingRefs.push({ fromFn, binding, propName });
            }
        } else if (fileHasTSNamespace) {
            namespaceRefs.push({ fromFn, nsName: name, propName });
        }
    };

    const handleMemberForThisOrSuper = (node: t.MemberExpression | t.OptionalMemberExpression) => {
        const currentFrame = fnStack[fnStack.length - 1];
        if (!currentFrame?.thisOwner) {
            return;
        }
        const isThis = typesModule.isThisExpression(node.object);
        const isSuper = typesModule.isSuper(node.object);
        if ((!isThis && !isSuper) || (isSuper && currentFrame.thisOwner.kind !== 'class')) {
            return;
        }
        const propName = getStaticPropertyName(node.property, node.computed, typesModule);
        if (propName !== undefined) {
            thisRefs.push({
                fromFn: currentFrame.node,
                owner: currentFrame.thisOwner,
                propName,
                superOnly: isSuper,
            });
        }
    };

    traverseFn(ast, {
        Class(path: BabelPath<t.Class>) {
            const classNode = path.node;
            const bucket = createMemberBucket();
            classBuckets.set(classNode, bucket);

            for (const member of classNode.body.body) {
                if (typesModule.isClassMethod(member) || typesModule.isClassPrivateMethod(member)) {
                    const propName = getStaticPropertyName(
                        member.key,
                        typesModule.isClassMethod(member) ? member.computed : false,
                        typesModule,
                    );
                    if (propName !== undefined) {
                        addMapList(bucket.fns, propName, member);
                    }
                } else if (
                    (typesModule.isClassProperty(member) ||
                        typesModule.isClassPrivateProperty(member) ||
                        typesModule.isClassAccessorProperty(member)) &&
                    member.value
                ) {
                    const propName = getStaticPropertyName(
                        member.key,
                        typesModule.isClassPrivateProperty(member) ? false : member.computed,
                        typesModule,
                    );
                    if (propName !== undefined) {
                        const sub = createExtracted();
                        extractFromExpression(member.value, sub, typesModule);
                        recordMemberIntoBucket(bucket, propName, sub, path.scope);
                    }
                }
            }

            if (classNode.id) {
                const targetScope = typesModule.isClassDeclaration(classNode)
                    ? path.parentPath?.scope ?? path.scope
                    : path.scope;
                const binding = targetScope.getBinding(classNode.id.name);
                if (binding) {
                    classByBinding.set(binding, classNode);
                    const sub = createExtracted();
                    extractFromClass(classNode, sub, typesModule);
                    registerExtractedForBinding(binding, sub, targetScope);
                }
            }

            if (classNode.superClass && typesModule.isIdentifier(classNode.superClass)) {
                const superBinding = (path.parentPath?.scope ?? path.scope).getBinding(
                    classNode.superClass.name,
                );
                if (superBinding && superBinding.kind !== 'module') {
                    classSuperBinding.set(classNode, superBinding);
                }
            }
        },
        ObjectExpression(path: BabelPath<t.ObjectExpression>) {
            const objNode = path.node;
            let info: ObjectMemberInfo | undefined;
            const ensureInfo = (): ObjectMemberInfo => {
                if (!info) {
                    info = { bucket: createMemberBucket(), spreadBindings: new Set() };
                    objectMembersByObj.set(objNode, info);
                }
                return info;
            };

            for (const prop of objNode.properties) {
                if (typesModule.isObjectMethod(prop)) {
                    const keyName = getStaticPropertyName(prop.key, prop.computed, typesModule);
                    if (keyName !== undefined) {
                        addMapList(ensureInfo().bucket.fns, keyName, prop);
                    }
                } else if (
                    typesModule.isObjectProperty(prop) &&
                    typesModule.isExpression(prop.value)
                ) {
                    const keyName = getStaticPropertyName(prop.key, prop.computed, typesModule);
                    if (keyName !== undefined) {
                        const sub = createExtracted();
                        extractFromExpression(prop.value, sub, typesModule);
                        if (
                            sub.functions.length > 0 ||
                            sub.referencedIds.length > 0 ||
                            sub.memberRefs.length > 0 ||
                            sub.thisMemberRefs.length > 0 ||
                            sub.bindArgIds.length > 0
                        ) {
                            const objInfo = ensureInfo();
                            recordMemberIntoBucket(objInfo.bucket, keyName, sub, path.scope);
                        }
                    }
                } else if (typesModule.isSpreadElement(prop)) {
                    const unwrappedArg = unwrapExpression(prop.argument, typesModule);
                    if (typesModule.isIdentifier(unwrappedArg)) {
                        const target = path.scope.getBinding(unwrappedArg.name);
                        if (target && target.kind !== 'module') {
                            ensureInfo().spreadBindings.add(target);
                        }
                    }
                }
            }
        },
        TSModuleDeclaration(path: BabelPath<t.TSModuleDeclaration>) {
            if (path.node.declare || !typesModule.isIdentifier(path.node.id)) {
                return;
            }
            const sub = createExtracted();
            extractFromTSNamespace(path.node, sub, typesModule);
            const outerScope = path.parentPath?.scope ?? path.scope;
            const binding = outerScope.getBinding(path.node.id.name);
            if (binding) {
                registerExtractedForBinding(binding, sub, outerScope);
            } else {
                const existing = tsNamespacesByName.get(path.node.id.name);
                if (existing) {
                    mergeExtracted(existing.extracted, sub);
                } else {
                    tsNamespacesByName.set(path.node.id.name, {
                        extracted: sub,
                        scope: outerScope,
                    });
                }
            }
        },
        Function: {
            enter(path: BabelPath<t.Function>) {
                const fnNode = path.node;
                if (typesModule.isFunctionDeclaration(fnNode) && fnNode.id) {
                    // Use enclosing scope so a parameter or local with the same name
                    // does not hijack the function's binding registration.
                    const outerScope = path.parentPath?.scope ?? path.scope;
                    const binding = outerScope.getBinding(fnNode.id.name);
                    if (binding) {
                        addMapSet(bindingFns, binding, fnNode);
                        addMapSet(bindingDirectFns, binding, fnNode);
                    }
                }
                if (fnStack.length > 0) {
                    addMapSet(edges, fnStack[fnStack.length - 1].node, fnNode);
                }
                const thisOwner = resolveThisOwner(path, fnOwnerMap, typesModule);
                fnOwnerMap.set(fnNode, thisOwner);
                fnStack.push({ node: fnNode, thisOwner });
            },
            exit() {
                fnStack.pop();
            },
        },
        VariableDeclarator(path: BabelPath<t.VariableDeclarator>) {
            const { id, init } = path.node;
            if (!init) {
                return;
            }
            const unwrappedInit = unwrapExpression(init, typesModule);
            if (typesModule.isIdentifier(id)) {
                const binding = path.scope.getBinding(id.name);
                if (binding) {
                    if (typesModule.isClassExpression(unwrappedInit)) {
                        classByBinding.set(binding, unwrappedInit);
                    } else if (typesModule.isObjectExpression(unwrappedInit)) {
                        objectBindingByObj.set(unwrappedInit, binding);
                    }
                }
            }
            const entries = extractDeclaratorBindings(id, init, typesModule);
            for (const { name, extracted } of entries) {
                const binding = path.scope.getBinding(name);
                if (binding) {
                    registerExtractedForBinding(binding, extracted, path.scope);
                }
            }
        },
        AssignmentExpression(path: BabelPath<t.AssignmentExpression>) {
            if (path.node.operator !== '=') {
                return;
            }
            const { left, right } = path.node;
            if (typesModule.isIdentifier(left)) {
                const binding = path.scope.getBinding(left.name);
                if (binding && binding.kind !== 'module') {
                    const unwrappedRight = unwrapExpression(right, typesModule);
                    if (typesModule.isObjectExpression(unwrappedRight)) {
                        objectBindingByObj.set(unwrappedRight, binding);
                    } else if (typesModule.isClassExpression(unwrappedRight)) {
                        classByBinding.set(binding, unwrappedRight);
                    }
                    const sub = createExtracted();
                    extractFromExpression(right, sub, typesModule);
                    extractDirectFunctionTargets(
                        right,
                        sub.directFunctions,
                        sub.directAliases,
                        typesModule,
                    );
                    registerExtractedForBinding(binding, sub, path.scope);
                }
            } else if (
                typesModule.isMemberExpression(left) &&
                typesModule.isIdentifier(left.object)
            ) {
                const binding = path.scope.getBinding(left.object.name);
                if (binding && binding.kind !== 'module') {
                    const sub = createExtracted();
                    extractFromExpression(right, sub, typesModule);
                    const propName = getStaticPropertyName(
                        left.property,
                        left.computed,
                        typesModule,
                    );
                    if (propName !== undefined) {
                        // Record attached property on the member bucket only (not `bindingFns`)
                        // so calling `helper()` does not falsely reach `helper.sub`.
                        recordMemberIntoBucket(
                            getOrCreateBindingBucket(binding),
                            propName,
                            sub,
                            path.scope,
                        );
                    } else {
                        registerExtractedForBinding(binding, sub, path.scope);
                    }
                }
            }
        },
        MemberExpression(path: BabelPath<t.MemberExpression>) {
            handleMemberForThisOrSuper(path.node);
        },
        OptionalMemberExpression(path: BabelPath<t.OptionalMemberExpression>) {
            handleMemberForThisOrSuper(path.node);
        },
        JSXOpeningElement(path: BabelPath<t.JSXOpeningElement>) {
            const currentFrame = fnStack[fnStack.length - 1];
            if (!currentFrame) {
                return;
            }
            const nameNode = path.node.name;
            if (typesModule.isJSXIdentifier(nameNode)) {
                // Lowercase JSX tags (`<div />`, `<span />`) are intrinsic elements.
                if (!/^[a-z]/.test(nameNode.name)) {
                    recordScopedRef(nameNode.name, undefined, path.scope, currentFrame.node);
                }
            } else if (typesModule.isJSXMemberExpression(nameNode)) {
                let current: t.JSXMemberExpression = nameNode;
                while (typesModule.isJSXMemberExpression(current.object)) {
                    current = current.object;
                }
                if (typesModule.isJSXIdentifier(current.object)) {
                    recordScopedRef(
                        current.object.name,
                        current.property.name,
                        path.scope,
                        currentFrame.node,
                    );
                }
            }
        },
        Identifier(path: BabelPath<t.Identifier>) {
            const currentFrame = fnStack[fnStack.length - 1];
            if (!currentFrame) {
                return;
            }
            const isLogicalAssignLeft =
                typesModule.isAssignmentExpression(path.parent) &&
                (path.parent.operator === '||=' || path.parent.operator === '??=') &&
                path.parent.left === path.node;
            if (
                !isLogicalAssignLeft &&
                !typesModule.isReferenced(path.node, path.parent, path.parentPath?.parent)
            ) {
                return;
            }
            const binding = path.scope.getBinding(path.node.name);
            if (binding ? binding.kind === 'module' : !fileHasTSNamespace) {
                return;
            }
            let propName: string | undefined;
            let isMemberObject = false;
            if (
                (typesModule.isMemberExpression(path.parent) ||
                    typesModule.isOptionalMemberExpression(path.parent)) &&
                path.parent.object === path.node
            ) {
                isMemberObject = true;
                propName = getStaticPropertyName(
                    path.parent.property,
                    path.parent.computed,
                    typesModule,
                );
            }
            // Skip RHS alias/destructuring initializers (`const { run } = api`, `const s = api`,
            // `const s = api.sub`) because VariableDeclarator already tracks the binding selectively;
            // visiting `api` here would pull in unpicked sibling methods.
            if (binding) {
                if (
                    typesModule.isVariableDeclarator(path.parent) &&
                    path.parent.init === path.node &&
                    (typesModule.isIdentifier(path.parent.id) ||
                        (typesModule.isObjectPattern(path.parent.id) &&
                            path.parent.id.properties.every(
                                (p) =>
                                    typesModule.isObjectProperty(p) &&
                                    getStaticPropertyName(p.key, p.computed, typesModule) !==
                                        undefined,
                            )))
                ) {
                    return;
                }
                const grandParent = path.parentPath?.parent;
                if (
                    isMemberObject &&
                    propName !== undefined &&
                    grandParent &&
                    typesModule.isVariableDeclarator(grandParent) &&
                    grandParent.init === path.parent &&
                    typesModule.isIdentifier(grandParent.id)
                ) {
                    return;
                }
            }
            // Handle `arguments[0]` in `.bind(arg0, ...)` and `<obj>.<method>.(call|apply)(thisArg, ...)`:
            // skip `call`/`apply` `thisArg`, and for `.bind` resolve only direct function bindings so
            // custom `.bind(fn)` HOFs unwrap `fn` without leaking sibling methods of objects/classes.
            let argPath: BabelPath = path;
            let memberHops = 0;
            while (argPath.parentPath) {
                const parent = argPath.parent;
                if (
                    typesModule.isTSAsExpression(parent) ||
                    typesModule.isTSTypeAssertion(parent) ||
                    typesModule.isTSNonNullExpression(parent) ||
                    typesModule.isTSSatisfiesExpression(parent) ||
                    typesModule.isTSInstantiationExpression(parent) ||
                    typesModule.isParenthesizedExpression(parent)
                ) {
                    argPath = argPath.parentPath;
                    continue;
                }
                if (
                    (typesModule.isMemberExpression(parent) ||
                        typesModule.isOptionalMemberExpression(parent)) &&
                    parent.object === argPath.node
                ) {
                    memberHops++;
                    argPath = argPath.parentPath;
                    continue;
                }
                if (
                    typesModule.isConditionalExpression(parent) &&
                    (parent.consequent === argPath.node || parent.alternate === argPath.node)
                ) {
                    argPath = argPath.parentPath;
                    continue;
                }
                if (
                    typesModule.isLogicalExpression(parent) &&
                    (parent.right === argPath.node ||
                        (parent.operator !== '&&' && parent.left === argPath.node))
                ) {
                    argPath = argPath.parentPath;
                    continue;
                }
                if (
                    typesModule.isSequenceExpression(parent) &&
                    parent.expressions[parent.expressions.length - 1] === argPath.node
                ) {
                    argPath = argPath.parentPath;
                    continue;
                }
                if (
                    typesModule.isAssignmentExpression(parent) &&
                    (parent.operator === '=' ||
                        parent.operator === '||=' ||
                        parent.operator === '??=' ||
                        parent.operator === '&&=') &&
                    (parent.right === argPath.node ||
                        ((parent.operator === '||=' || parent.operator === '??=') &&
                            parent.left === argPath.node))
                ) {
                    argPath = argPath.parentPath;
                    continue;
                }
                break;
            }
            if (
                (typesModule.isCallExpression(argPath.parent) ||
                    typesModule.isOptionalCallExpression(argPath.parent)) &&
                argPath.parent.arguments[0] === argPath.node &&
                typesModule.isExpression(argPath.parent.callee)
            ) {
                const callee = unwrapExpression(argPath.parent.callee, typesModule);
                if (
                    typesModule.isMemberExpression(callee) ||
                    typesModule.isOptionalMemberExpression(callee)
                ) {
                    const calleeProp = getStaticPropertyName(
                        callee.property,
                        callee.computed,
                        typesModule,
                    );
                    const calleeObj = unwrapExpression(callee.object, typesModule);
                    if (calleeProp === 'bind') {
                        if (
                            memberHops === 0 &&
                            binding &&
                            !isInTypeOnlyContext(path, currentFrame.node, typesModule)
                        ) {
                            bindingRefs.push({
                                fromFn: currentFrame.node,
                                binding,
                                propName: undefined,
                                directFnOnly: true,
                            });
                        }
                        return;
                    }
                    if (
                        (calleeProp === 'call' || calleeProp === 'apply') &&
                        (typesModule.isMemberExpression(calleeObj) ||
                            typesModule.isOptionalMemberExpression(calleeObj))
                    ) {
                        return;
                    }
                }
            }
            if (isLogicalAssignLeft || isInTypeOnlyContext(path, currentFrame.node, typesModule)) {
                return;
            }
            if (binding) {
                bindingRefs.push({ fromFn: currentFrame.node, binding, propName });
            } else {
                namespaceRefs.push({ fromFn: currentFrame.node, nsName: path.node.name, propName });
            }
        },
    });

    const bindingIds = new Map<BabelBinding, number>();
    let nextBindingId = 0;
    const getBindingId = (binding: BabelBinding): number => {
        let id = bindingIds.get(binding);
        if (id === undefined) {
            id = nextBindingId++;
            bindingIds.set(binding, id);
        }
        return id;
    };

    const classIds = new Map<t.Class, number>();
    let nextClassId = 0;
    const getClassId = (cls: t.Class): number => {
        let id = classIds.get(cls);
        if (id === undefined) {
            id = nextClassId++;
            classIds.set(cls, id);
        }
        return id;
    };

    const objectIds = new Map<t.ObjectExpression, number>();
    let nextObjectId = 0;
    const getObjectId = (obj: t.ObjectExpression): number => {
        let id = objectIds.get(obj);
        if (id === undefined) {
            id = nextObjectId++;
            objectIds.set(obj, id);
        }
        return id;
    };

    const resolveDirectBindingFunctions = (
        roots: Iterable<BabelBinding>,
        visited: Set<string>,
    ): t.Function[] => {
        const result: t.Function[] = [];
        const worklist: BabelBinding[] = [...roots];
        while (worklist.length > 0) {
            const cur = worklist.pop();
            if (!cur) {
                continue;
            }
            const key = `db:${getBindingId(cur)}`;
            if (visited.has(key)) {
                continue;
            }
            visited.add(key);
            const direct = bindingDirectFns.get(cur);
            if (direct) {
                result.push(...direct);
            }
            const aliases = bindingDirectAliases.get(cur);
            if (aliases) {
                for (const alias of aliases) {
                    worklist.push(alias);
                }
            }
        }
        return result;
    };

    const resolveBucketProp = (
        bucket: MemberBucket,
        propName: string,
        visited: Set<string>,
        resolveSelfProp?: (selfProp: string, vis: Set<string>) => t.Function[],
    ): t.Function[] => {
        const result: t.Function[] = [];
        const fns = bucket.fns.get(propName);
        if (fns) {
            result.push(...fns);
        }
        const aliases = bucket.aliases.get(propName);
        if (aliases) {
            for (const target of aliases) {
                result.push(...resolveBindingFunctions(target, undefined, visited));
            }
        }
        const mrefs = bucket.memberRefs.get(propName);
        if (mrefs) {
            for (const mref of mrefs) {
                result.push(...resolveBindingFunctions(mref.binding, mref.propName, visited));
            }
        }
        const bindAliases = bucket.bindArgAliases.get(propName);
        if (bindAliases) {
            const directTargets = resolveDirectBindingFunctions(bindAliases, visited);
            result.push(...directTargets);
        }
        if (resolveSelfProp) {
            const selfAliases = bucket.thisAliases.get(propName);
            if (selfAliases) {
                for (const selfProp of selfAliases) {
                    result.push(...resolveSelfProp(selfProp, visited));
                }
            }
        }
        return result;
    };

    const resolveClassForBinding = (binding: BabelBinding): t.Class | undefined => {
        const seen = new Set<BabelBinding>();
        const stack: BabelBinding[] = [binding];
        while (stack.length > 0) {
            const cur = stack.pop()!;
            if (seen.has(cur)) {
                continue;
            }
            seen.add(cur);
            const cls = classByBinding.get(cur);
            if (cls) {
                return cls;
            }
            const aliases = bindingAliases.get(cur);
            if (aliases) {
                for (const alias of aliases) {
                    stack.push(alias);
                }
            }
        }
        return undefined;
    };

    const resolveClassMember = (
        classNode: t.Class,
        propName: string,
        superOnly: boolean,
        visited: Set<string>,
    ): t.Function[] => {
        const visitKey = `cls:${getClassId(classNode)}:${superOnly ? 's' : 'c'}:${propName}`;
        if (visited.has(visitKey)) {
            return [];
        }
        visited.add(visitKey);

        const result: t.Function[] = [];
        const visitedClasses = new Set<t.Class>();
        let current: t.Class | undefined = classNode;
        let step = 0;
        while (current && !visitedClasses.has(current)) {
            visitedClasses.add(current);
            if (!superOnly || step > 0) {
                const bucket = classBuckets.get(current);
                if (bucket) {
                    const ownerClass = current;
                    result.push(
                        ...resolveBucketProp(bucket, propName, visited, (selfProp, vis) =>
                            resolveClassMember(
                                selfProp.startsWith('#') ? ownerClass : classNode,
                                selfProp,
                                false,
                                vis,
                            ),
                        ),
                    );
                }
            }
            // Private names (`#foo`) are lexically scoped to the declaring class and never inherited.
            if (propName.startsWith('#')) {
                break;
            }
            const superBind = classSuperBinding.get(current);
            current = superBind ? resolveClassForBinding(superBind) : undefined;
            step++;
        }
        return result;
    };

    const resolveObjectMember = (
        objNode: t.ObjectExpression,
        propName: string,
        visited: Set<string>,
    ): t.Function[] => {
        const visitKey = `obj:${getObjectId(objNode)}:${propName}`;
        if (visited.has(visitKey)) {
            return [];
        }
        visited.add(visitKey);

        const result: t.Function[] = [];
        const resolveSelf = (selfProp: string, vis: Set<string>) =>
            resolveObjectMember(objNode, selfProp, vis);
        const objInfo = objectMembersByObj.get(objNode);
        if (objInfo) {
            result.push(...resolveBucketProp(objInfo.bucket, propName, visited, resolveSelf));
            for (const spreadBinding of objInfo.spreadBindings) {
                result.push(...resolveBindingFunctions(spreadBinding, propName, visited, false));
            }
        }
        const objBinding = objectBindingByObj.get(objNode);
        if (objBinding) {
            const bindingBucket = bindingBuckets.get(objBinding);
            if (bindingBucket) {
                result.push(...resolveBucketProp(bindingBucket, propName, visited, resolveSelf));
            }
        }
        return result;
    };

    const collectMemberTargetBindings = (
        binding: BabelBinding,
        propName: string,
        out: Set<BabelBinding>,
        visited: Set<string>,
    ): void => {
        const key = `mtb:${getBindingId(binding)}:p:${propName}`;
        if (visited.has(key)) {
            return;
        }
        visited.add(key);

        const bucket = bindingBuckets.get(binding);
        if (bucket) {
            const directAliases = bucket.aliases.get(propName);
            if (directAliases) {
                for (const target of directAliases) {
                    out.add(target);
                }
            }
            const nestedMrefs = bucket.memberRefs.get(propName);
            if (nestedMrefs) {
                for (const mref of nestedMrefs) {
                    collectMemberTargetBindings(mref.binding, mref.propName, out, visited);
                }
            }
        }
        const spreadAliases = bindingSpreadAliases.get(binding);
        if (spreadAliases) {
            for (const spreadTarget of spreadAliases) {
                collectMemberTargetBindings(spreadTarget, propName, out, visited);
            }
        }
    };

    const resolveBindingFunctions = (
        binding: BabelBinding,
        propName: string | undefined,
        visited: Set<string>,
        allowFnProtoFallback = true,
    ): t.Function[] => {
        const visitKey =
            propName !== undefined
                ? `${getBindingId(binding)}:p:${propName}:${allowFnProtoFallback ? 1 : 0}`
                : `${getBindingId(binding)}:*`;
        if (visited.has(visitKey)) {
            return [];
        }
        visited.add(visitKey);

        const result: t.Function[] = [];
        if (propName !== undefined) {
            const bucket = bindingBuckets.get(binding);
            if (bucket) {
                result.push(...resolveBucketProp(bucket, propName, visited));
            }
            const cls = classByBinding.get(binding);
            if (cls) {
                result.push(...resolveClassMember(cls, propName, false, visited));
            }
            const spreadAliases = bindingSpreadAliases.get(binding);
            if (spreadAliases) {
                for (const spreadTarget of spreadAliases) {
                    result.push(...resolveBindingFunctions(spreadTarget, propName, visited, false));
                }
            }
            // Follow member-aliased or destructured sub-objects (`const s = api.sub; s.run()`).
            // Note: inline nested object literals (`{ sub: { leaf() {} } }`) have no separate
            // binding for `sub`, so they fall back conservatively to all functions under `api.sub`.
            const mrefAliases = bindingDirectMemberAliases.get(binding);
            if (mrefAliases) {
                for (const mref of mrefAliases) {
                    const targetBindings = new Set<BabelBinding>();
                    collectMemberTargetBindings(
                        mref.binding,
                        mref.propName,
                        targetBindings,
                        new Set(),
                    );
                    if (targetBindings.size > 0) {
                        for (const targetBind of targetBindings) {
                            result.push(
                                ...resolveBindingFunctions(targetBind, propName, visited, false),
                            );
                        }
                    } else {
                        result.push(
                            ...resolveBindingFunctions(mref.binding, mref.propName, visited),
                        );
                    }
                }
            }
            if (
                allowFnProtoFallback &&
                result.length === 0 &&
                (propName === 'call' || propName === 'apply' || propName === 'bind')
            ) {
                result.push(...resolveBindingFunctions(binding, undefined, visited));
            }
            return result;
        }

        const direct = bindingFns.get(binding);
        if (direct) {
            result.push(...direct);
        }
        const mrefAliases = bindingMemberRefAliases.get(binding);
        if (mrefAliases) {
            for (const mref of mrefAliases) {
                result.push(...resolveBindingFunctions(mref.binding, mref.propName, visited));
            }
        }
        const aliases = bindingAliases.get(binding);
        if (aliases) {
            for (const alias of aliases) {
                result.push(...resolveBindingFunctions(alias, undefined, visited));
            }
        }
        const bindAliases = bindingBindArgAliases.get(binding);
        if (bindAliases) {
            const directTargets = resolveDirectBindingFunctions(bindAliases, visited);
            result.push(...directTargets);
        }
        return result;
    };

    for (const ref of bindingRefs) {
        const targets = ref.directFnOnly
            ? resolveDirectBindingFunctions([ref.binding], new Set())
            : resolveBindingFunctions(ref.binding, ref.propName, new Set());
        for (const targetFn of targets) {
            if (targetFn !== ref.fromFn) {
                addMapSet(edges, ref.fromFn, targetFn);
            }
        }
    }

    if (tsNamespacesByName.size > 0) {
        const resolveNamespaceBindArgIds = (
            ids: readonly string[],
            scope: BabelPath['scope'],
            visited: Set<string>,
            out: t.Function[],
        ) => {
            const bindBindings: BabelBinding[] = [];
            for (const id of ids) {
                const target = scope.getBinding(id);
                if (target && target.kind !== 'module') {
                    bindBindings.push(target);
                }
            }
            if (bindBindings.length > 0) {
                const directTargets = resolveDirectBindingFunctions(bindBindings, visited);
                out.push(...directTargets);
            }
        };
        for (const ref of namespaceRefs) {
            const nsEntry = tsNamespacesByName.get(ref.nsName);
            if (!nsEntry) {
                continue;
            }
            const { extracted: ns, scope } = nsEntry;
            const visited = new Set<string>();
            const targets: t.Function[] = [];
            if (ref.propName !== undefined) {
                const propFns = ns.members.get(ref.propName);
                if (propFns) {
                    targets.push(...propFns);
                }
                const propAliases = ns.memberAliases.get(ref.propName);
                if (propAliases) {
                    for (const aliasName of propAliases) {
                        const target = scope.getBinding(aliasName);
                        if (target && target.kind !== 'module') {
                            targets.push(...resolveBindingFunctions(target, undefined, visited));
                        }
                    }
                }
                const propMrefs = ns.memberMemberRefs.get(ref.propName);
                if (propMrefs) {
                    for (const mref of propMrefs) {
                        const target = scope.getBinding(mref.objectName);
                        if (target && target.kind !== 'module') {
                            targets.push(
                                ...resolveBindingFunctions(target, mref.propName, visited),
                            );
                        }
                    }
                }
                const propBindIds = ns.memberBindArgIds.get(ref.propName);
                if (propBindIds) {
                    resolveNamespaceBindArgIds(propBindIds, scope, visited, targets);
                }
            } else {
                targets.push(...ns.functions);
                for (const aliasName of ns.referencedIds) {
                    const target = scope.getBinding(aliasName);
                    if (target && target.kind !== 'module') {
                        targets.push(...resolveBindingFunctions(target, undefined, visited));
                    }
                }
                for (const mref of ns.memberRefs) {
                    const target = scope.getBinding(mref.objectName);
                    if (target && target.kind !== 'module') {
                        targets.push(...resolveBindingFunctions(target, mref.propName, visited));
                    }
                }
                if (ns.bindArgIds.length > 0) {
                    resolveNamespaceBindArgIds(ns.bindArgIds, scope, visited, targets);
                }
            }
            for (const targetFn of targets) {
                if (targetFn !== ref.fromFn) {
                    addMapSet(edges, ref.fromFn, targetFn);
                }
            }
        }
    }

    for (const ref of thisRefs) {
        const visited = new Set<string>();
        const targets =
            ref.owner.kind === 'class'
                ? resolveClassMember(ref.owner.node, ref.propName, ref.superOnly, visited)
                : resolveObjectMember(ref.owner.node, ref.propName, visited);
        for (const targetFn of targets) {
            if (targetFn !== ref.fromFn) {
                addMapSet(edges, ref.fromFn, targetFn);
            }
        }
    }

    // BFS from depth-0 seeds up to `maxDepth`.
    const reachable = new Set<t.Function>(seeds);
    let frontier: t.Function[] = [...seeds];
    for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
        const nextFrontier: t.Function[] = [];
        for (const fn of frontier) {
            const neighbors = edges.get(fn);
            if (!neighbors) {
                continue;
            }
            for (const neighbor of neighbors) {
                if (!reachable.has(neighbor)) {
                    reachable.add(neighbor);
                    nextFrontier.push(neighbor);
                }
            }
        }
        frontier = nextFrontier;
    }

    return reachable;
}
