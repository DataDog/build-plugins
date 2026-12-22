// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

// A position in an original source file: 1-based line, 0-based column.
export type SourcePosition = {
    line: number;
    column: number;
};

// An instrumented function found in an emitted chunk.
export type ChunkFunction = {
    functionId: string;
    // Index of the enclosing instrumented function in the same chunk.
    parentIndex: number | undefined;
    // Original positions of the function body's opening and closing brace.
    // Both are undefined when either one can't be mapped.
    start: SourcePosition | undefined;
    end: SourcePosition | undefined;
};

export type ChunkFunctions = {
    filepath: string;
    // Undefined when the chunk has no debug ID.
    debugId: string | undefined;
    functions: ChunkFunction[];
    // Repository-relative paths of source files that shipped in this chunk, when known.
    sourceFiles?: readonly string[];
};

// A function that was not instrumented, recorded from its module's AST. Plain data so bundler
// caches can store it alongside the module.
export type ModuleUninstrumentedFunction = {
    // `<module path>;<qualified name>`, matching the readable IDs of instrumented functions.
    readableId: string;
    // Original positions of the function body's start and end, or undefined when unmapped.
    start: SourcePosition | undefined;
    end: SourcePosition | undefined;
    // Readable ID of the closest enclosing function in the same module, if any.
    parentReadableId: string | undefined;
};

export type SymbolTableEntry = {
    // Identifies the entry: the same function in several chunks has the same key.
    key: string;
    // Hash of the readable ID for instrumented functions; undefined for uninstrumented functions.
    functionId: string | undefined;
    instrumented: boolean;
    name: string;
    // Path relative to the repository root.
    sourceFile: string;
    start: SourcePosition | undefined;
    end: SourcePosition | undefined;
    // Key of the enclosing function's entry, when it's in the same file.
    parentKey: string | undefined;
    // Ordered parameter and top-level local variable names, used to hydrate positional arrays.
    paramNames?: string[];
    localNames?: string[];
};

export type SymbolTable = {
    entries: SymbolTableEntry[];
    // Debug IDs of the build's chunks. Undefined when a chunk with instrumented functions has none.
    chunkDebugIds: string[] | undefined;
    // For each source file, the debug IDs of the chunks that contain its functions.
    // Undefined in the same case as `chunkDebugIds`.
    fileChunkDebugIds: Map<string, string[]> | undefined;
};
