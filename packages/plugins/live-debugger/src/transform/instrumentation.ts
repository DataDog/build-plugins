// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type * as t from '@babel/types';

import type { BabelPath, BabelTypesModule } from './babel-path.types';

function hasSkipComment(path: BabelPath, skipComment: string): boolean {
    if (path.node.leadingComments) {
        for (const comment of path.node.leadingComments) {
            if (comment.value.includes(skipComment)) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Check if a function should be skipped based on comments.
 *
 * Walks up the AST from the function node through wrapping expression/declaration
 * nodes (VariableDeclarator, VariableDeclaration, ExportNamedDeclaration, etc.)
 * and checks leadingComments at each level. Stops at statement-level boundaries
 * so that comments on unrelated statements are never matched.
 *
 * After reaching a statement boundary (e.g. VariableDeclaration), also checks the
 * parent if it is an export declaration, because `export const fn = ...` attaches
 * the comment to the ExportNamedDeclaration, one level above the statement.
 */
export function shouldSkipFunction(
    functionPath: BabelPath<t.Function>,
    skipComment: string,
    typesModule: BabelTypesModule,
): boolean {
    let current: BabelPath | null = functionPath;

    while (current) {
        if (hasSkipComment(current, skipComment)) {
            return true;
        }

        // Stop once we reach a statement or export declaration — that is the
        // outermost node where Babel would attach a line-level leading comment.
        if (
            typesModule.isStatement(current.node) ||
            typesModule.isExportDeclaration(current.node)
        ) {
            // For `export const fn = ...`, the comment is on the ExportDeclaration
            // which wraps the VariableDeclaration statement.
            if (current.parentPath && typesModule.isExportDeclaration(current.parentPath.node)) {
                return hasSkipComment(current.parentPath, skipComment);
            }
            break;
        }

        current = current.parentPath;
    }

    return false;
}

/**
 * Check if function should be instrumented
 * Skips: generators, constructors, and functions that see a `globalThis` binding
 */
export function canInstrumentFunction(
    functionPath: BabelPath<t.Function>,
    typesModule: BabelTypesModule,
): boolean {
    const node = functionPath.node;

    // Skip generators
    if (node.generator) {
        return false;
    }

    // Skip constructors
    if (typesModule.isClassMethod(node) && node.kind === 'constructor') {
        return false;
    }

    // Skip functions where `globalThis` resolves to a local binding, such as a
    // parameter or a module-level `var globalThis`: the probe guard reads
    // `globalThis.$dd1` and would read that binding instead.
    if (functionPath.scope.getBinding('globalThis')) {
        return false;
    }

    return true;
}

/**
 * Whether a function body has fewer than `minSize` own runtime AST nodes.
 *
 * Counts AST nodes inside `functionNode.body` (excluding the outer `BlockStatement` wrapper so an
 * empty `{}` body has size 0), stopping early once `minSize` is reached. Nested functions count as
 * 1 node without descending into their own parameters or bodies, and TypeScript type-only nodes
 * are skipped (unwrapping runtime expression wrappers like `as`, `satisfies`, and `!`) so verbose
 * type annotations don't inflate a function's size.
 */
export function isFunctionSmallerThan(
    functionNode: t.Function,
    minSize: number,
    typesModule: BabelTypesModule,
): boolean {
    if (minSize <= 0) {
        return false;
    }

    const body = functionNode.body;
    const stack: t.Node[] = typesModule.isBlockStatement(body) ? [...body.body] : [body];
    let count = 0;

    while (stack.length > 0) {
        const node = stack.pop()!;

        if (
            typesModule.isTSAsExpression(node) ||
            typesModule.isTSSatisfiesExpression(node) ||
            typesModule.isTSNonNullExpression(node) ||
            typesModule.isTSTypeAssertion(node) ||
            typesModule.isTSInstantiationExpression(node)
        ) {
            stack.push(node.expression);
            continue;
        }

        // Count runtime TypeScript enums and namespaces (`!node.declare`), skipping erased type
        // nodes. (`const enum` and type-only namespaces are still counted as a small overcount.)
        if (typesModule.isTSEnumDeclaration(node) || typesModule.isTSModuleDeclaration(node)) {
            if (node.declare) {
                continue;
            }
        } else {
            const nodeType: string = node.type;
            if (
                nodeType.startsWith('TS') &&
                !typesModule.isTSEnumMember(node) &&
                !typesModule.isTSModuleBlock(node) &&
                nodeType !== 'TSEnumBody'
            ) {
                continue;
            }
        }

        count++;
        if (count >= minSize) {
            return false;
        }

        // Count nested functions as a single expression/declaration in the enclosing function,
        // without attributing their own body size to the enclosing function.
        if (typesModule.isFunction(node)) {
            continue;
        }

        const keys = typesModule.VISITOR_KEYS[node.type];
        if (!keys) {
            continue;
        }

        for (const key of keys) {
            const child: unknown = Reflect.get(node, key);
            if (!child) {
                continue;
            }
            if (Array.isArray(child)) {
                for (const item of child) {
                    if (typesModule.isNode(item)) {
                        stack.push(item);
                    }
                }
            } else if (typesModule.isNode(child)) {
                stack.push(child);
            }
        }
    }

    return true;
}
