// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

/**
 * Local type declaration for `@babel/traverse` that avoids the structural
 * incompatibility between `@types/babel__traverse`'s bundled copy of
 * `@babel/types` and the directly imported `@babel/types` package.
 *
 * Only the subset of the API used by this plugin is declared.
 */
declare module '@babel/traverse' {
    import type * as t from '@babel/types';

    import type { BabelPath } from './babel-path.types';

    type VisitorHandler<T extends t.Node> = (path: BabelPath<T>) => void;

    // Handlers called when the traversal enters a node and when it leaves it.
    interface VisitorHandlers<T extends t.Node> {
        enter?: VisitorHandler<T>;
        exit?: VisitorHandler<T>;
    }

    interface Visitor {
        AssignmentExpression?:
            | VisitorHandler<t.AssignmentExpression>
            | VisitorHandlers<t.AssignmentExpression>;
        Class?: VisitorHandler<t.Class> | VisitorHandlers<t.Class>;
        Function?: VisitorHandler<t.Function> | VisitorHandlers<t.Function>;
        Identifier?: VisitorHandler<t.Identifier> | VisitorHandlers<t.Identifier>;
        JSXOpeningElement?:
            | VisitorHandler<t.JSXOpeningElement>
            | VisitorHandlers<t.JSXOpeningElement>;
        MemberExpression?: VisitorHandler<t.MemberExpression> | VisitorHandlers<t.MemberExpression>;
        ObjectExpression?: VisitorHandler<t.ObjectExpression> | VisitorHandlers<t.ObjectExpression>;
        OptionalMemberExpression?:
            | VisitorHandler<t.OptionalMemberExpression>
            | VisitorHandlers<t.OptionalMemberExpression>;
        TSModuleDeclaration?:
            | VisitorHandler<t.TSModuleDeclaration>
            | VisitorHandlers<t.TSModuleDeclaration>;
        VariableDeclarator?:
            | VisitorHandler<t.VariableDeclarator>
            | VisitorHandlers<t.VariableDeclarator>;
    }

    function traverse(ast: object, visitor: Visitor): void;

    export default traverse;
}
