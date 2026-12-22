// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import { FUNCTION_ID_SEPARATOR } from '../constants';
import { isOutsideRoot } from '../transform/functionIdPath';
import { canBeAncestorReadableId, parseFunctionId } from '../transform/functionId';
import type { FunctionVariables } from '../transform/scopeTracker';

import type {
    ChunkFunction,
    ChunkFunctions,
    ModuleUninstrumentedFunction,
    SourcePosition,
    SymbolTable,
    SymbolTableEntry,
} from './types';

export type SymbolTableResult = {
    table: SymbolTable;
    // Module paths of functions dropped because they're outside the repository.
    outsideModulePaths: Set<string>;
    // Function IDs dropped because no module kept their readable ID, for instance because a
    // bundler cache dropped it.
    unnamedFunctionIds: Set<string>;
    // Readable IDs that couldn't be parsed.
    invalidReadableIds: Set<string>;
};

// The readable ID that a function ID is the hash of. A cache can also return modules that a version
// of the plugin from before the hashes instrumented, whose function IDs are still readable IDs. A
// hash never contains the separator.
const getReadableId = (functionId: string, readableIds: ReadonlyMap<string, string>) => {
    const readableId = readableIds.get(functionId);
    if (readableId === undefined && functionId.includes(FUNCTION_ID_SEPARATOR)) {
        return functionId;
    }
    return readableId;
};

const formatPosition = (position: SourcePosition | undefined) =>
    position ? `${position.line}:${position.column}` : '';

const comparePositions = (a: SourcePosition, b: SourcePosition): number =>
    a.line - b.line || a.column - b.column;

// Whether [outerStart, outerEnd] encloses [innerStart, innerEnd], allowing equal boundaries
// (for example single-line nested functions mapped through a line-only source map).
const contains = (
    outerStart: SourcePosition,
    outerEnd: SourcePosition,
    innerStart: SourcePosition,
    innerEnd: SourcePosition,
): boolean =>
    comparePositions(outerStart, innerStart) <= 0 && comparePositions(innerEnd, outerEnd) <= 0;

// Whether [outerStart, outerEnd] encloses [innerStart, innerEnd] with at least one strict boundary.
const containsStrictly = (
    outerStart: SourcePosition,
    outerEnd: SourcePosition,
    innerStart: SourcePosition,
    innerEnd: SourcePosition,
): boolean => {
    const startOrder = comparePositions(outerStart, innerStart);
    const endOrder = comparePositions(innerEnd, outerEnd);
    return startOrder <= 0 && endOrder <= 0 && (startOrder < 0 || endOrder < 0);
};

// Whether `parent` can genuinely enclose `child` in the same file. Minifiers can inline a sibling
// function into its caller, so generated chunk nesting alone is not enough: verify readable-ID
// ancestry and, when both have source locations, inclusive source-position containment.
// Note: a top-level anonymous parent (`<anonymous>`) passes readable-ID ancestry for any top-level
// function, so rejecting a sibling inlined into it requires source positions.
const canEnclose = (
    parent: Pick<ChunkFunction, 'start' | 'end'>,
    parentReadableId: string,
    child: Pick<ChunkFunction, 'start' | 'end'>,
    childReadableId: string,
): boolean => {
    if (!canBeAncestorReadableId(parentReadableId, childReadableId)) {
        return false;
    }
    if (parent.start && parent.end && child.start && child.end) {
        return contains(parent.start, parent.end, child.start, child.end);
    }
    return true;
};

// The same function can be in several chunks, or in several output formats of the same build.
// IDs are only unique within a module, and modules of the same file, such as a file imported with
// different queries, can share IDs. Functions that share an ID but are at different places are
// different functions, so the key includes the location.
const getEntryKey = (chunkFunction: ChunkFunction, sourceFile: string) => {
    const start = formatPosition(chunkFunction.start);
    const end = formatPosition(chunkFunction.end);
    return [chunkFunction.functionId, sourceFile, start, end].join('\0');
};

const getUninstrumentedEntryKey = (
    readableId: string,
    sourceFile: string,
    start: SourcePosition | undefined,
    end: SourcePosition | undefined,
) =>
    ['uninstrumented', readableId, sourceFile, formatPosition(start), formatPosition(end)].join(
        '\0',
    );

const hasOverlappingInstrumented = (
    uninstrumented: ModuleUninstrumentedFunction,
    candidates: readonly SymbolTableEntry[] | undefined,
): boolean => {
    if (!candidates || candidates.length === 0) {
        return false;
    }
    const uninstStart = uninstrumented.start;
    const uninstEnd = uninstrumented.end;
    if (!uninstStart || !uninstEnd) {
        return true;
    }
    return candidates.some(
        (candidate) =>
            !candidate.start ||
            !candidate.end ||
            (candidate.start.line <= uninstEnd.line && uninstStart.line <= candidate.end.line),
    );
};

// In some chunks a copy of a function can't be mapped, while other copies can. A copy without a
// line range then adds nothing, so drop it and attach its children to its own parent.
const removeUnlocatedCopies = (
    entries: SymbolTableEntry[],
    readableIdByKey: ReadonlyMap<string, string>,
): SymbolTableEntry[] => {
    const getFunctionKey = (entry: SymbolTableEntry) => {
        if (entry.instrumented && entry.functionId !== undefined) {
            return `i\0${entry.functionId}\0${entry.sourceFile}`;
        }
        const readableId = readableIdByKey.get(entry.key) ?? entry.key;
        return `u\0${readableId}\0${entry.sourceFile}`;
    };
    const locatedEntries = entries.filter((entry) => entry.start);
    const locatedFunctionKeys = new Set(locatedEntries.map(getFunctionKey));
    const removedParentKeys = new Map<string, string | undefined>();

    const keptEntries = entries.filter((entry) => {
        const functionKey = getFunctionKey(entry);
        if (entry.start || !locatedFunctionKeys.has(functionKey)) {
            return true;
        }
        removedParentKeys.set(entry.key, entry.parentKey);
        return false;
    });

    const keptEntryByKey = new Map<string, SymbolTableEntry>();
    for (const entry of keptEntries) {
        keptEntryByKey.set(entry.key, entry);
    }

    const getKeptParentKey = (entry: SymbolTableEntry) => {
        const entryReadableId = readableIdByKey.get(entry.key);
        let keptParentKey = entry.parentKey;
        const visited = new Set<string>([entry.key]);

        while (keptParentKey !== undefined && !visited.has(keptParentKey)) {
            visited.add(keptParentKey);
            if (removedParentKeys.has(keptParentKey)) {
                keptParentKey = removedParentKeys.get(keptParentKey);
                continue;
            }

            const candidate = keptEntryByKey.get(keptParentKey);
            if (!candidate) {
                return undefined;
            }

            const candidateReadableId = readableIdByKey.get(candidate.key);
            if (
                candidate.sourceFile === entry.sourceFile &&
                candidateReadableId !== undefined &&
                entryReadableId !== undefined &&
                canEnclose(candidate, candidateReadableId, entry, entryReadableId)
            ) {
                return candidate.key;
            }

            keptParentKey = candidate.parentKey;
        }

        return undefined;
    };

    return keptEntries.map((entry) => {
        const parentKey = getKeptParentKey(entry);
        return { ...entry, parentKey };
    });
};

type LocatedEntry = SymbolTableEntry & {
    start: SourcePosition;
    end: SourcePosition;
};

const isLocatedEntry = (entry: SymbolTableEntry): entry is LocatedEntry =>
    entry.start !== undefined && entry.end !== undefined;

const findTightestEnclosing = (
    candidates: readonly LocatedEntry[],
    inner: LocatedEntry,
    readableIdByKey: ReadonlyMap<string, string>,
): LocatedEntry | undefined => {
    const innerReadableId = readableIdByKey.get(inner.key);
    let best: LocatedEntry | undefined;
    for (const candidate of candidates) {
        if (candidate.key === inner.key) {
            continue;
        }
        if (!containsStrictly(candidate.start, candidate.end, inner.start, inner.end)) {
            continue;
        }
        const candidateReadableId = readableIdByKey.get(candidate.key);
        if (
            candidateReadableId !== undefined &&
            innerReadableId !== undefined &&
            !canBeAncestorReadableId(candidateReadableId, innerReadableId)
        ) {
            continue;
        }
        if (!best) {
            best = candidate;
            continue;
        }
        if (containsStrictly(best.start, best.end, candidate.start, candidate.end)) {
            best = candidate;
        } else if (!containsStrictly(candidate.start, candidate.end, best.start, best.end)) {
            const candidateSpan = candidate.end.line - candidate.start.line;
            const bestSpan = best.end.line - best.start.line;
            if (candidateSpan < bestSpan) {
                best = candidate;
            }
        }
    }
    return best;
};

// When the same function appears in multiple chunks (or multiple times in one chunk), keep the
// tightest valid located parent rather than whatever chunk happened to be processed first.
const shouldPreferParent = (
    currentParentKey: string | undefined,
    candidateParentKey: string,
    entries: ReadonlyMap<string, SymbolTableEntry>,
): boolean => {
    if (currentParentKey === undefined) {
        return true;
    }

    const currentParent = entries.get(currentParentKey);
    const candidateParent = entries.get(candidateParentKey);
    if (!currentParent || !candidateParent) {
        return false;
    }

    if (!isLocatedEntry(currentParent) && isLocatedEntry(candidateParent)) {
        return true;
    }
    if (isLocatedEntry(currentParent) && !isLocatedEntry(candidateParent)) {
        return false;
    }
    if (
        isLocatedEntry(currentParent) &&
        isLocatedEntry(candidateParent) &&
        containsStrictly(
            currentParent.start,
            currentParent.end,
            candidateParent.start,
            candidateParent.end,
        )
    ) {
        return true;
    }
    return hasAncestor(candidateParentKey, currentParentKey, entries);
};

// Check whether `potentialAncestorKey` is already reachable from `startKey` via `parentKey` links.
const hasAncestor = (
    startKey: string,
    potentialAncestorKey: string,
    entryByKey: ReadonlyMap<string, SymbolTableEntry>,
): boolean => {
    let currentKey: string | undefined = startKey;
    const visited = new Set<string>();
    while (currentKey !== undefined && !visited.has(currentKey)) {
        if (currentKey === potentialAncestorKey) {
            return true;
        }
        visited.add(currentKey);
        currentKey = entryByKey.get(currentKey)?.parentKey;
    }
    return false;
};

// Link uninstrumented functions to their enclosing parent (instrumented or uninstrumented) and
// reparent instrumented functions that sit inside an uninstrumented function (such as an arrow
// inside a class constructor or a `@dd-no-instrumentation` wrapper).
const resolveMixedNesting = (
    entries: SymbolTableEntry[],
    readableIdByKey: ReadonlyMap<string, string>,
    uninstrumentedParentReadableIdByKey: ReadonlyMap<string, string | undefined>,
): SymbolTableEntry[] => {
    const hasUninstrumented = entries.some((entry) => !entry.instrumented);
    if (!hasUninstrumented) {
        return entries;
    }

    const mutableEntries = entries.map((entry) => ({ ...entry }));
    const entryByKey = new Map<string, SymbolTableEntry>();
    const entriesByFile = new Map<string, SymbolTableEntry[]>();

    for (const entry of mutableEntries) {
        entryByKey.set(entry.key, entry);
        const fileEntries = entriesByFile.get(entry.sourceFile) ?? [];
        fileEntries.push(entry);
        entriesByFile.set(entry.sourceFile, fileEntries);
    }

    for (const fileEntries of entriesByFile.values()) {
        const uninstrumentedInFile = fileEntries.filter((entry) => !entry.instrumented);
        if (uninstrumentedInFile.length === 0) {
            continue;
        }

        const entriesByReadableId = new Map<string, SymbolTableEntry[]>();
        for (const entry of fileEntries) {
            const readableId = readableIdByKey.get(entry.key);
            if (readableId !== undefined) {
                const list = entriesByReadableId.get(readableId) ?? [];
                list.push(entry);
                entriesByReadableId.set(readableId, list);
            }
        }

        const locatedEntries = fileEntries.filter(isLocatedEntry);
        const locatedUninstrumented = uninstrumentedInFile.filter(isLocatedEntry);

        for (const entry of uninstrumentedInFile) {
            const parentReadableId = uninstrumentedParentReadableIdByKey.get(entry.key);
            let resolvedParent: SymbolTableEntry | undefined;

            if (parentReadableId !== undefined) {
                const rawCandidates = entriesByReadableId.get(parentReadableId) ?? [];
                const candidates = rawCandidates.filter((candidate) => candidate.key !== entry.key);
                if (candidates.length === 1) {
                    // `parentReadableId` comes directly from Babel's AST before bundling, so a
                    // unique match is authoritative even when an instrumented parent uses a
                    // line-only chunk source map (`column: 0`) while `entry` has exact AST columns.
                    resolvedParent = candidates[0];
                } else if (candidates.length > 1) {
                    if (isLocatedEntry(entry)) {
                        const locatedCandidates = candidates.filter(isLocatedEntry);
                        const tightest = findTightestEnclosing(
                            locatedCandidates,
                            entry,
                            readableIdByKey,
                        );
                        const lineContaining = locatedCandidates.find(
                            (candidate) =>
                                candidate.start.line <= entry.start.line &&
                                entry.end.line <= candidate.end.line,
                        );
                        resolvedParent = tightest ?? lineContaining ?? candidates[0];
                    } else {
                        resolvedParent = candidates[0];
                    }
                }
            }

            if (parentReadableId !== undefined && !resolvedParent && isLocatedEntry(entry)) {
                resolvedParent = findTightestEnclosing(locatedEntries, entry, readableIdByKey);
            }

            if (resolvedParent && !hasAncestor(resolvedParent.key, entry.key, entryByKey)) {
                entry.parentKey = resolvedParent.key;
            }
        }

        for (const entry of fileEntries) {
            if (!entry.instrumented || !isLocatedEntry(entry)) {
                continue;
            }

            const enclosingUninstrumented = findTightestEnclosing(
                locatedUninstrumented,
                entry,
                readableIdByKey,
            );
            if (!enclosingUninstrumented) {
                continue;
            }

            const currentParent =
                entry.parentKey !== undefined ? entryByKey.get(entry.parentKey) : undefined;
            const shouldReparent =
                currentParent === undefined ||
                (isLocatedEntry(currentParent) &&
                    containsStrictly(
                        currentParent.start,
                        currentParent.end,
                        enclosingUninstrumented.start,
                        enclosingUninstrumented.end,
                    ));

            if (
                shouldReparent &&
                !hasAncestor(enclosingUninstrumented.key, entry.key, entryByKey)
            ) {
                entry.parentKey = enclosingUninstrumented.key;
            }
        }
    }

    return mutableEntries;
};

/**
 * Map the output's chunks and collected uninstrumented module functions to one entry per function,
 * deduplicated across chunks. Each instrumented function takes its file and name from the readable
 * ID that its function ID is the hash of.
 */
export const buildSymbolTable = (
    chunks: ChunkFunctions[],
    readableIds: ReadonlyMap<string, string>,
    uninstrumentedFunctions: readonly ModuleUninstrumentedFunction[] = [],
    functionVariables?: ReadonlyMap<string, FunctionVariables>,
): SymbolTableResult => {
    const entries = new Map<string, SymbolTableEntry>();
    const readableIdByKey = new Map<string, string>();
    const instrumentedByReadableId = new Map<string, SymbolTableEntry[]>();
    const uninstrumentedParentReadableIdByKey = new Map<string, string | undefined>();
    const fileChunkDebugIds = new Map<string, Set<string>>();
    const shippedFileDebugIds = new Map<string, Set<string>>();
    const shippedFilesWithoutDebugId = new Set<string>();
    const chunkDebugIds = new Set<string>();
    const outsideModulePaths = new Set<string>();
    const unnamedFunctionIds = new Set<string>();
    const invalidReadableIds = new Set<string>();
    let hasCompleteDebugIds = true;

    for (const chunk of chunks) {
        if (chunk.debugId) {
            chunkDebugIds.add(chunk.debugId);
        } else if (chunk.functions.length > 0) {
            hasCompleteDebugIds = false;
        }

        if (chunk.sourceFiles) {
            for (const sourceFile of chunk.sourceFiles) {
                if (chunk.debugId) {
                    const debugIds = shippedFileDebugIds.get(sourceFile) ?? new Set();
                    debugIds.add(chunk.debugId);
                    shippedFileDebugIds.set(sourceFile, debugIds);
                } else {
                    shippedFilesWithoutDebugId.add(sourceFile);
                }
            }
        }

        // Per function of the chunk, by index.
        const keys: (string | undefined)[] = [];
        const sourceFiles: (string | undefined)[] = [];
        const chunkReadableIds: (string | undefined)[] = [];

        // The closest enclosing function in the same file that can genuinely contain this function.
        const getParentKey = (
            chunkFunction: ChunkFunction,
            sourceFile: string,
            readableId: string,
        ) => {
            let parentIndex = chunkFunction.parentIndex;
            while (parentIndex !== undefined) {
                const candidateKey = keys[parentIndex];
                const candidateReadableId = chunkReadableIds[parentIndex];
                if (
                    sourceFiles[parentIndex] === sourceFile &&
                    candidateKey !== undefined &&
                    candidateReadableId !== undefined &&
                    canEnclose(
                        chunk.functions[parentIndex],
                        candidateReadableId,
                        chunkFunction,
                        readableId,
                    )
                ) {
                    return candidateKey;
                }
                parentIndex = chunk.functions[parentIndex].parentIndex;
            }
            return undefined;
        };

        for (const chunkFunction of chunk.functions) {
            const readableId = getReadableId(chunkFunction.functionId, readableIds);
            if (readableId === undefined) {
                unnamedFunctionIds.add(chunkFunction.functionId);
                keys.push(undefined);
                sourceFiles.push(undefined);
                chunkReadableIds.push(undefined);
                continue;
            }

            const parsedId = parseFunctionId(readableId);
            if (!parsedId) {
                invalidReadableIds.add(readableId);
                keys.push(undefined);
                sourceFiles.push(undefined);
                chunkReadableIds.push(undefined);
                continue;
            }

            // The transform makes the path relative to the repository root.
            const sourceFile = parsedId.modulePath;
            if (isOutsideRoot(sourceFile)) {
                outsideModulePaths.add(sourceFile);
                keys.push(undefined);
                sourceFiles.push(undefined);
                chunkReadableIds.push(undefined);
                continue;
            }

            const key = getEntryKey(chunkFunction, sourceFile);
            const parentKey = getParentKey(chunkFunction, sourceFile, readableId);
            keys.push(key);
            sourceFiles.push(sourceFile);
            chunkReadableIds.push(readableId);

            if (chunk.debugId) {
                const debugIds = fileChunkDebugIds.get(sourceFile) ?? new Set();
                debugIds.add(chunk.debugId);
                fileChunkDebugIds.set(sourceFile, debugIds);
            }

            const existing = entries.get(key);
            if (!existing) {
                const variables = functionVariables?.get(chunkFunction.functionId);
                const entry: SymbolTableEntry = {
                    key,
                    functionId: chunkFunction.functionId,
                    instrumented: true,
                    name: parsedId.name,
                    sourceFile,
                    start: chunkFunction.start,
                    end: chunkFunction.end,
                    parentKey,
                    ...(variables
                        ? { paramNames: variables.params, localNames: variables.locals }
                        : {}),
                };
                entries.set(key, entry);
                readableIdByKey.set(key, readableId);
                const list = instrumentedByReadableId.get(readableId) ?? [];
                list.push(entry);
                instrumentedByReadableId.set(readableId, list);
            } else if (
                parentKey !== undefined &&
                parentKey !== existing.parentKey &&
                shouldPreferParent(existing.parentKey, parentKey, entries) &&
                !hasAncestor(parentKey, key, entries)
            ) {
                existing.parentKey = parentKey;
            }
        }
    }

    for (const uninstrumented of uninstrumentedFunctions) {
        const parsedId = parseFunctionId(uninstrumented.readableId);
        if (!parsedId) {
            invalidReadableIds.add(uninstrumented.readableId);
            continue;
        }

        const sourceFile = parsedId.modulePath;
        if (isOutsideRoot(sourceFile)) {
            outsideModulePaths.add(sourceFile);
            continue;
        }

        const instrumentedCandidates = instrumentedByReadableId.get(uninstrumented.readableId);
        if (hasOverlappingInstrumented(uninstrumented, instrumentedCandidates)) {
            continue;
        }

        const key = getUninstrumentedEntryKey(
            uninstrumented.readableId,
            sourceFile,
            uninstrumented.start,
            uninstrumented.end,
        );
        if (!entries.has(key)) {
            entries.set(key, {
                key,
                functionId: undefined,
                instrumented: false,
                name: parsedId.name,
                sourceFile,
                start: uninstrumented.start,
                end: uninstrumented.end,
                parentKey: undefined,
            });
            readableIdByKey.set(key, uninstrumented.readableId);
            uninstrumentedParentReadableIdByKey.set(key, uninstrumented.parentReadableId);
            const shippedDebugIds = shippedFileDebugIds.get(sourceFile);
            if (shippedDebugIds) {
                const debugIds = fileChunkDebugIds.get(sourceFile) ?? new Set();
                for (const id of shippedDebugIds) {
                    debugIds.add(id);
                }
                fileChunkDebugIds.set(sourceFile, debugIds);
            }
            if (shippedFilesWithoutDebugId.has(sourceFile)) {
                hasCompleteDebugIds = false;
            }
        }
    }

    const publishDebugIds = hasCompleteDebugIds && chunkDebugIds.size > 0;
    const sortedChunkDebugIds = [...chunkDebugIds].sort();
    const sortedFileEntries = [...fileChunkDebugIds].map(([sourceFile, debugIds]) => {
        const sortedDebugIds = [...debugIds].sort();
        return [sourceFile, sortedDebugIds] as const;
    });
    const sortedFileChunkDebugIds = new Map(sortedFileEntries);

    // Never publish incomplete chunk membership.
    const allEntries = [...entries.values()];
    const locatedEntries = removeUnlocatedCopies(allEntries, readableIdByKey);
    const resolvedEntries = resolveMixedNesting(
        locatedEntries,
        readableIdByKey,
        uninstrumentedParentReadableIdByKey,
    );
    const table: SymbolTable = {
        entries: resolvedEntries,
        chunkDebugIds: publishDebugIds ? sortedChunkDebugIds : undefined,
        fileChunkDebugIds: publishDebugIds ? sortedFileChunkDebugIds : undefined,
    };

    return { table, outsideModulePaths, unnamedFunctionIds, invalidReadableIds };
};
