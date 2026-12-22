// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import type {
    EncodedSourceMap,
    SourceMapInput,
    SourceMapSegment,
    TraceMap,
} from '@jridgewell/trace-mapping';

import type { ModuleUninstrumentedFunction, SourcePosition } from './types';

// Runtime subset of `@jridgewell/trace-mapping` passed in by callers so the live-debugger worker
// can load it lazily via `workerRequire` without emitting top-level external requires.
export type TraceMappingRuntime = {
    TraceMap: new (map: SourceMapInput) => TraceMap;
    decodedMappings: (map: TraceMap) => readonly (readonly SourceMapSegment[])[];
    traceSegment: (
        map: TraceMap,
        line: number,
        column: number,
    ) => Readonly<SourceMapSegment> | null;
};

type TraceLookupRuntime = Pick<TraceMappingRuntime, 'decodedMappings' | 'traceSegment'>;

type MappedPosition = SourcePosition & {
    sourceIndex: number;
};

// The original position of the closest segment at or before a generated position, if it's mapped.
const getMappedPosition = (
    traceMap: TraceMap,
    generated: SourcePosition,
    traceMapping: TraceLookupRuntime,
): MappedPosition | undefined => {
    const segment = traceMapping.traceSegment(traceMap, generated.line - 1, generated.column);
    if (!segment || segment.length === 1) {
        return undefined;
    }

    return { line: segment[2] + 1, column: segment[3], sourceIndex: segment[1] };
};

// Index of the first segment at or after `column`.
const findSegmentIndex = (segments: readonly SourceMapSegment[], column: number): number => {
    let low = 0;
    let high = segments.length;
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (segments[middle][0] < column) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    return low;
};

// The original position of the first mapped segment between two generated positions, both included.
const getFirstMappedPosition = (
    traceMap: TraceMap,
    from: SourcePosition,
    to: SourcePosition,
    traceMapping: TraceLookupRuntime,
): MappedPosition | undefined => {
    const lines = traceMapping.decodedMappings(traceMap);

    for (let line = from.line; line <= to.line; line++) {
        const segments = lines[line - 1] ?? [];
        const firstIndex = line === from.line ? findSegmentIndex(segments, from.column) : 0;
        const lastColumn = line === to.line ? to.column : Infinity;

        for (
            let index = firstIndex;
            index < segments.length && segments[index][0] <= lastColumn;
            index++
        ) {
            const segment = segments[index];
            if (segment.length !== 1) {
                return { line: segment[2] + 1, column: segment[3], sourceIndex: segment[1] };
            }
        }
    }

    return undefined;
};

// The original position of the last mapped segment of `sourceIndex` between two generated
// positions, both included.
const getLastMappedPosition = (
    traceMap: TraceMap,
    from: SourcePosition,
    to: SourcePosition,
    sourceIndex: number,
    traceMapping: TraceLookupRuntime,
): SourcePosition | undefined => {
    const lines = traceMapping.decodedMappings(traceMap);

    for (let line = to.line; line >= from.line; line--) {
        const segments = lines[line - 1] ?? [];
        const lastIndex =
            line === to.line ? findSegmentIndex(segments, to.column + 1) - 1 : segments.length - 1;
        const firstColumn = line === from.line ? from.column : 0;

        for (let index = lastIndex; index >= 0 && segments[index][0] >= firstColumn; index--) {
            const segment = segments[index];
            if (segment.length !== 1 && segment[1] === sourceIndex) {
                return { line: segment[2] + 1, column: segment[3] };
            }
        }
    }

    return undefined;
};

/**
 * Map a generated range to its original source range via `traceMap`.
 * Returns undefined when either endpoint cannot be mapped or maps backwards.
 */
export const locateSourceRange = (
    traceMap: TraceMap,
    generatedStart: SourcePosition,
    generatedEnd: SourcePosition,
    traceMapping: TraceLookupRuntime,
): { start: SourcePosition; end: SourcePosition } | undefined => {
    const mappedStart =
        getMappedPosition(traceMap, generatedStart, traceMapping) ??
        getFirstMappedPosition(traceMap, generatedStart, generatedEnd, traceMapping);
    if (!mappedStart) {
        return undefined;
    }

    const start: SourcePosition = { line: mappedStart.line, column: mappedStart.column };
    let end = getLastMappedPosition(
        traceMap,
        generatedStart,
        generatedEnd,
        mappedStart.sourceIndex,
        traceMapping,
    );
    if (!end) {
        // Line-only source maps only record a segment at column 0 of each line, so a single-line
        // range starting after column 0 has no segment inside [generatedStart, generatedEnd].
        const fallbackEnd = getMappedPosition(traceMap, generatedEnd, traceMapping);
        if (fallbackEnd && fallbackEnd.sourceIndex === mappedStart.sourceIndex) {
            end = { line: fallbackEnd.line, column: fallbackEnd.column };
        }
    }
    if (!end || end.line < start.line) {
        return undefined;
    }

    return { start, end };
};

const isIdentitySourceMap = (inputMap: SourceMapInput, code: string): boolean => {
    if (typeof inputMap !== 'object' || inputMap === null) {
        return false;
    }
    const sourcesContent: unknown = Reflect.get(inputMap, 'sourcesContent');
    return (
        Array.isArray(sourcesContent) && sourcesContent.length === 1 && sourcesContent[0] === code
    );
};

// Ensure the value is a valid `@jridgewell/trace-mapping` input (string or object with mappings).
const isEncodedSourceMap = (value: unknown): value is EncodedSourceMap => {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    const mappings: unknown = Reflect.get(value, 'mappings');
    return typeof mappings === 'string';
};

/**
 * Map Babel AST body positions of uninstrumented functions back through an upstream loader or
 * plugin source map so they refer to the original source file.
 */
export const mapUninstrumentedPositions = (
    functions: ModuleUninstrumentedFunction[],
    code: string,
    inputMap: unknown,
    traceMapping: TraceMappingRuntime,
): ModuleUninstrumentedFunction[] => {
    if (functions.length === 0 || !inputMap) {
        return functions;
    }

    let validInputMap: SourceMapInput | undefined;
    if (typeof inputMap === 'string') {
        validInputMap = inputMap;
    } else if (isEncodedSourceMap(inputMap)) {
        validInputMap = inputMap;
    }
    if (!validInputMap) {
        return functions;
    }

    if (isIdentitySourceMap(validInputMap, code)) {
        return functions;
    }

    let traceMap: TraceMap;
    try {
        traceMap = new traceMapping.TraceMap(validInputMap);
    } catch {
        return functions;
    }

    return functions.map((fn) => {
        if (!fn.start || !fn.end) {
            return fn;
        }
        const mapped = locateSourceRange(traceMap, fn.start, fn.end, traceMapping);
        return {
            readableId: fn.readableId,
            start: mapped?.start,
            end: mapped?.end,
            parentReadableId: fn.parentReadableId,
        };
    });
};
