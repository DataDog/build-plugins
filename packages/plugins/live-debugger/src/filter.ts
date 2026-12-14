// Unless explicitly stated otherwise all files in this repository are licensed under the MIT License.
// This product includes software developed at Datadog (https://www.datadoghq.com/).
// Copyright 2019-Present Datadog, Inc.

import path from 'path';
import picomatch from 'picomatch';

import { DEFAULT_EXCLUDE, DEFAULT_FILE_EXTENSIONS } from './constants';
import type { FileExtensions, LiveDebuggerOptionsWithDefaults } from './types';

type Pattern = string | RegExp;
type Matcher = (id: string) => boolean;

const BACKSLASH_PATTERN = /\\/g;
const WINDOWS_ABSOLUTE_PATH_PATTERN = /^(?:[A-Z]:[\\/]|\\\\)/i;
const ID_SUFFIX_PATTERN = /[?#]/;

const normalizePath = (filePath: string): string => filePath.replace(BACKSLASH_PATTERN, '/');

const resolveGlob = (glob: string): string => {
    if (
        glob.startsWith('**') ||
        path.isAbsolute(glob) ||
        WINDOWS_ABSOLUTE_PATH_PATTERN.test(glob)
    ) {
        return normalizePath(glob);
    }

    const absoluteGlob = path.resolve(glob);
    return normalizePath(absoluteGlob);
};

const createPatternMatcher = (pattern: Pattern): Matcher => {
    if (pattern instanceof RegExp) {
        return (id) => {
            const normalizedId = normalizePath(id);
            const matches = pattern.test(normalizedId);
            pattern.lastIndex = 0;
            return matches;
        };
    }

    const glob = resolveGlob(pattern);
    const matchesGlob = picomatch(glob, { dot: true });
    return (id) => {
        const normalizedId = normalizePath(id);
        return matchesGlob(normalizedId);
    };
};

const createPatternFilter = (include: readonly Pattern[], exclude: readonly Pattern[]): Matcher => {
    const includeMatchers = include.map(createPatternMatcher);
    const excludeMatchers = exclude.map(createPatternMatcher);

    return (id) => {
        if (excludeMatchers.some((matches) => matches(id))) {
            return false;
        }

        return includeMatchers.length === 0 || includeMatchers.some((matches) => matches(id));
    };
};

const createFileExtensionFilter = (fileExtensions: FileExtensions): Matcher => {
    if (fileExtensions === 'all') {
        return () => true;
    }

    const normalizedExtensions = fileExtensions.map((extension) => extension.toLowerCase());
    return (id) => {
        const [filePath] = id.split(ID_SUFFIX_PATTERN);
        const normalizedFilePath = filePath.toLowerCase();
        return normalizedExtensions.some((extension) => normalizedFilePath.endsWith(extension));
    };
};

export const createFileFilter = (
    options: Pick<LiveDebuggerOptionsWithDefaults, 'include' | 'exclude' | 'fileExtensions'>,
): Matcher => {
    const matchesPatterns = createPatternFilter(options.include, options.exclude);
    const matchesFileExtension = createFileExtensionFilter(options.fileExtensions);

    return (id) => matchesFileExtension(id) && matchesPatterns(id);
};

const getSymbolFileExtensions = (fileExtensions: FileExtensions): string[] => {
    if (fileExtensions === 'all') {
        return [...DEFAULT_FILE_EXTENSIONS];
    }
    const seen = new Set(DEFAULT_FILE_EXTENSIONS.map((extension) => extension.toLowerCase()));
    const merged: string[] = [...DEFAULT_FILE_EXTENSIONS];
    for (const extension of fileExtensions) {
        const normalized = extension.toLowerCase();
        if (!seen.has(normalized)) {
            seen.add(normalized);
            merged.push(extension);
        }
    }
    return merged;
};

// Matches any module whose functions should appear in the symbol table: everything that gets
// instrumented, plus repo-local JS/TS modules excluded only by a narrower `include`/`exclude` or
// `fileExtensions` configuration (still skipping `DEFAULT_EXCLUDE`, such as `node_modules` and
// virtual modules).
export const createSymbolCollectionFilter = (
    options: Pick<LiveDebuggerOptionsWithDefaults, 'fileExtensions'>,
    shouldInstrumentFile: Matcher,
): Matcher => {
    const symbolFileExtensions = getSymbolFileExtensions(options.fileExtensions);
    const matchesSymbolFileExtension = createFileExtensionFilter(symbolFileExtensions);
    const matchesDefaultExcludes = createPatternFilter([], DEFAULT_EXCLUDE);

    return (id) =>
        shouldInstrumentFile(id) || (matchesSymbolFileExtension(id) && matchesDefaultExcludes(id));
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const createFileExtensionPattern = (fileExtensions: FileExtensions): RegExp | undefined => {
    if (fileExtensions === 'all') {
        return undefined;
    }

    const escapedExtensions = fileExtensions.map(escapeRegExp);
    return new RegExp(`(?:${escapedExtensions.join('|')})(?:[?#].*)?$`, 'i');
};

const patternsEqual = (a: Pattern, b: Pattern): boolean => {
    if (a instanceof RegExp && b instanceof RegExp) {
        return a.source === b.source && a.flags === b.flags;
    }
    return a === b;
};

const isNodeModulesOnlyPattern = (pattern: Pattern): boolean => {
    if (typeof pattern === 'string') {
        return (
            !pattern.startsWith('!') &&
            /(?:^|\/)node_modules(?:\/|$)/.test(pattern) &&
            !pattern.includes('{')
        );
    }
    return (
        !pattern.source.includes('|') &&
        !pattern.source.includes('(?') &&
        /node_modules/.test(pattern.source)
    );
};

// Return the patterns that exclude both instrumentation and symbol collection, so the bundler's
// native transform filter can still skip `node_modules` and virtual modules without hiding
// repo-local files excluded only from instrumentation.
export const getNativeExcludePatterns = (exclude: readonly Pattern[]): Pattern[] =>
    exclude.filter(
        (userPattern) =>
            DEFAULT_EXCLUDE.some((defaultPattern) => patternsEqual(defaultPattern, userPattern)) ||
            isNodeModulesOnlyPattern(userPattern),
    );

export const getNativeIncludePatterns = (
    options: Pick<LiveDebuggerOptionsWithDefaults, 'include' | 'fileExtensions'>,
    collectUninstrumented = true,
): Pattern[] => {
    if (!collectUninstrumented) {
        const fileExtensionPattern = createFileExtensionPattern(options.fileExtensions);
        return fileExtensionPattern ? [fileExtensionPattern] : [...options.include];
    }

    if (options.fileExtensions !== 'all') {
        const symbolFileExtensions = getSymbolFileExtensions(options.fileExtensions);
        const symbolExtensionPattern = createFileExtensionPattern(symbolFileExtensions);
        return symbolExtensionPattern ? [symbolExtensionPattern] : [];
    }

    if (options.include.length === 0) {
        return [];
    }

    const defaultExtensionPattern = createFileExtensionPattern([...DEFAULT_FILE_EXTENSIONS]);
    return defaultExtensionPattern
        ? [defaultExtensionPattern, ...options.include]
        : [...options.include];
};
