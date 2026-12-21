import {
  ArtifactValidationError,
  DEFAULT_ARTIFACT_LIMITS,
  MAX_ORIGINAL_FILENAME_LENGTH,
  MAX_ORIGINAL_FUNCTION_LENGTH,
  MAX_SOURCE_MAP_COORDINATE,
  MAX_SOURCE_ROOT_LENGTH,
  normalizeDebugId,
} from './limits.js';

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_DECODE = new Int8Array(128).fill(-1);
for (let index = 0; index < BASE64_CHARS.length; index += 1) {
  BASE64_DECODE[BASE64_CHARS.charCodeAt(index)] = index;
}

export interface SourceMapValidationLimits {
  readonly maxSourceCount: number;
  readonly maxMappingTokenCount: number;
  readonly maxSectionCount: number;
  readonly maxDebugIdLength: number;
}

export interface SourceMapValidationResult {
  readonly debugId?: string;
  readonly sourceCount: number;
  readonly mappingTokenCount: number;
}

export interface OriginalPosition {
  readonly source: string;
  /** 1-based original line number. */
  readonly line: number;
  /** 0-based original column number (Source Map v3 convention). */
  readonly column: number;
  readonly name?: string;
}

export interface SymbolicatedStackFrame {
  readonly originalFilename?: string;
  readonly originalFunction?: string;
  readonly originalLineno?: number;
  /** 1-based original column number (Error v1 convention). */
  readonly originalColno?: number;
  readonly inApp?: boolean;
  readonly mapped: boolean;
}

interface RawSourceMapV3 {
  readonly version: 3;
  readonly file?: string;
  readonly sourceRoot?: string;
  readonly sources: readonly string[];
  readonly sourcesContent?: readonly (string | null)[];
  readonly names: readonly string[];
  readonly mappings: string;
  readonly debugId?: string;
  readonly debug_id?: string;
  readonly ignoreList?: readonly number[];
  readonly x_google_ignoreList?: readonly number[];
}

interface RawIndexedSourceMapV3 {
  readonly version: 3;
  readonly file?: string;
  readonly debugId?: string;
  readonly debug_id?: string;
  readonly sections: readonly {
    readonly offset: { readonly line: number; readonly column: number };
    readonly map: RawSourceMapV3;
  }[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isOptionalNullableStringArray(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((item) => item === null || typeof item === 'string'))
  );
}

function isOptionalNumberArray(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.every((item) => typeof item === 'number' && Number.isInteger(item) && item >= 0))
  );
}

function extractDebugId(record: Record<string, unknown>, maxLength: number): string | undefined {
  const raw = record.debugId ?? record.debug_id;
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new ArtifactValidationError('invalid_debug_id', 'Source map debugId must be a string.');
  }
  return normalizeDebugId(raw, maxLength);
}

function countAndValidateMappings(mappings: string, maxTokens: number): number {
  let tokenCount = 0;
  let inSegment = false;

  for (let index = 0; index < mappings.length; index += 1) {
    const code = mappings.charCodeAt(index);
    if (code === 59 /* ; */ || code === 44 /* , */) {
      inSegment = false;
      continue;
    }
    if (code >= 128 || BASE64_DECODE[code] === -1) {
      throw new ArtifactValidationError(
        'invalid_source_map',
        'Source map mappings contain invalid Base64 VLQ characters.',
      );
    }
    if (!inSegment) {
      inSegment = true;
      tokenCount += 1;
      if (tokenCount > maxTokens) {
        throw new ArtifactValidationError(
          'source_map_too_complex',
          `Source map exceeds the ${maxTokens} mapping-token limit.`,
        );
      }
    }
  }
  return tokenCount;
}

function validateRegularMapObject(
  record: Record<string, unknown>,
  limits: SourceMapValidationLimits,
): {
  readonly map: RawSourceMapV3;
  readonly sourceCount: number;
  readonly mappingTokenCount: number;
} {
  if (record.version !== 3) {
    throw new ArtifactValidationError(
      'invalid_source_map',
      'Only Source Map Revision 3 (version: 3) is supported.',
    );
  }
  if (!isStringArray(record.sources)) {
    throw new ArtifactValidationError(
      'invalid_source_map',
      'Source map sources must be a string array.',
    );
  }
  if (record.sources.length > limits.maxSourceCount) {
    throw new ArtifactValidationError(
      'source_map_too_complex',
      `Source map exceeds the ${limits.maxSourceCount} source-count limit.`,
    );
  }
  if (!isStringArray(record.names)) {
    throw new ArtifactValidationError(
      'invalid_source_map',
      'Source map names must be a string array.',
    );
  }
  if (typeof record.mappings !== 'string') {
    throw new ArtifactValidationError(
      'invalid_source_map',
      'Source map mappings must be a string.',
    );
  }
  if (record.sourceRoot !== undefined && typeof record.sourceRoot !== 'string') {
    throw new ArtifactValidationError(
      'invalid_source_map',
      'Source map sourceRoot must be a string.',
    );
  }
  if (typeof record.sourceRoot === 'string' && record.sourceRoot.length > MAX_SOURCE_ROOT_LENGTH) {
    throw new ArtifactValidationError(
      'invalid_source_map',
      `Source map sourceRoot exceeds the ${MAX_SOURCE_ROOT_LENGTH}-character limit.`,
    );
  }
  const sourceRoot = typeof record.sourceRoot === 'string' ? record.sourceRoot : undefined;
  for (const source of record.sources) {
    if (source.length > MAX_ORIGINAL_FILENAME_LENGTH) {
      throw new ArtifactValidationError(
        'invalid_source_map',
        `Source map source path exceeds the ${MAX_ORIGINAL_FILENAME_LENGTH}-character limit.`,
      );
    }
    const resolved = resolveSourceName(sourceRoot, source);
    if (resolved.length === 0 || resolved.length > MAX_ORIGINAL_FILENAME_LENGTH) {
      throw new ArtifactValidationError(
        'invalid_source_map',
        `Resolved source map filename must be 1–${MAX_ORIGINAL_FILENAME_LENGTH} characters.`,
      );
    }
  }
  for (const name of record.names) {
    if (name.length > MAX_ORIGINAL_FUNCTION_LENGTH) {
      throw new ArtifactValidationError(
        'invalid_source_map',
        `Source map symbol name exceeds the ${MAX_ORIGINAL_FUNCTION_LENGTH}-character limit.`,
      );
    }
  }
  if (record.file !== undefined && typeof record.file !== 'string') {
    throw new ArtifactValidationError('invalid_source_map', 'Source map file must be a string.');
  }
  if (!isOptionalNullableStringArray(record.sourcesContent)) {
    throw new ArtifactValidationError(
      'invalid_source_map',
      'Source map sourcesContent must contain only strings or null.',
    );
  }
  if (
    !isOptionalNumberArray(record.ignoreList) ||
    !isOptionalNumberArray(record.x_google_ignoreList)
  ) {
    throw new ArtifactValidationError(
      'invalid_source_map',
      'Source map ignoreList must contain only non-negative integers.',
    );
  }

  const mappingTokenCount = countAndValidateMappings(record.mappings, limits.maxMappingTokenCount);
  return {
    map: record as unknown as RawSourceMapV3,
    sourceCount: record.sources.length,
    mappingTokenCount,
  };
}

function validateParsedMap(
  parsed: unknown,
  limits: SourceMapValidationLimits,
):
  | {
      readonly kind: 'regular';
      readonly map: RawSourceMapV3;
      readonly metadata: SourceMapValidationResult;
    }
  | {
      readonly kind: 'indexed';
      readonly map: RawIndexedSourceMapV3;
      readonly metadata: SourceMapValidationResult;
    } {
  if (!isPlainObject(parsed)) {
    throw new ArtifactValidationError('invalid_source_map', 'Source map must be a JSON object.');
  }
  if (parsed.version !== 3) {
    throw new ArtifactValidationError(
      'invalid_source_map',
      'Only Source Map Revision 3 (version: 3) is supported.',
    );
  }
  const debugId = extractDebugId(parsed, limits.maxDebugIdLength);

  if (parsed.sections !== undefined) {
    if (!Array.isArray(parsed.sections)) {
      throw new ArtifactValidationError(
        'invalid_source_map',
        'Indexed source map sections must be an array.',
      );
    }
    if (parsed.sections.length > limits.maxSectionCount) {
      throw new ArtifactValidationError(
        'source_map_too_complex',
        `Source map exceeds the ${limits.maxSectionCount} section limit.`,
      );
    }
    let totalSources = 0;
    let totalTokens = 0;
    let prevLine = -1;
    let prevColumn = -1;
    for (const section of parsed.sections) {
      if (
        !isPlainObject(section) ||
        !isPlainObject(section.offset) ||
        !isPlainObject(section.map)
      ) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          'Indexed source map section must contain offset and inline map objects.',
        );
      }
      const { line, column } = section.offset;
      if (
        typeof line !== 'number' ||
        !Number.isInteger(line) ||
        line < 0 ||
        line > MAX_SOURCE_MAP_COORDINATE ||
        typeof column !== 'number' ||
        !Number.isInteger(column) ||
        column < 0 ||
        column > MAX_SOURCE_MAP_COORDINATE
      ) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          `Indexed source map offset must use integers within 0..${MAX_SOURCE_MAP_COORDINATE}.`,
        );
      }
      if (line < prevLine || (line === prevLine && column <= prevColumn)) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          'Indexed source map sections must have strictly increasing non-overlapping offsets.',
        );
      }
      prevLine = line;
      prevColumn = column;
      if (section.map.sections !== undefined) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          'Nested indexed source map sections are not supported.',
        );
      }
      const validated = validateRegularMapObject(section.map, {
        ...limits,
        maxSourceCount: limits.maxSourceCount - totalSources,
        maxMappingTokenCount: limits.maxMappingTokenCount - totalTokens,
      });
      totalSources += validated.sourceCount;
      totalTokens += validated.mappingTokenCount;
    }
    return {
      kind: 'indexed',
      map: parsed as unknown as RawIndexedSourceMapV3,
      metadata: {
        ...(debugId === undefined ? {} : { debugId }),
        sourceCount: totalSources,
        mappingTokenCount: totalTokens,
      },
    };
  }

  const validated = validateRegularMapObject(parsed, limits);
  return {
    kind: 'regular',
    map: validated.map,
    metadata: {
      ...(debugId === undefined ? {} : { debugId }),
      sourceCount: validated.sourceCount,
      mappingTokenCount: validated.mappingTokenCount,
    },
  };
}

export function validateSourceMapV3(
  jsonText: string,
  limits: Partial<SourceMapValidationLimits> = {},
): SourceMapValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new ArtifactValidationError('invalid_source_map', 'Source map is not valid JSON.');
  }
  const effective: SourceMapValidationLimits = {
    maxSourceCount: limits.maxSourceCount ?? DEFAULT_ARTIFACT_LIMITS.maxSourceCount,
    maxMappingTokenCount:
      limits.maxMappingTokenCount ?? DEFAULT_ARTIFACT_LIMITS.maxMappingTokenCount,
    maxSectionCount: limits.maxSectionCount ?? DEFAULT_ARTIFACT_LIMITS.maxSectionCount,
    maxDebugIdLength: limits.maxDebugIdLength ?? DEFAULT_ARTIFACT_LIMITS.maxDebugIdLength,
  };
  const validated = validateParsedMap(parsed, effective);
  // Fully decode all VLQ segments, enforce coordinate ceilings, and verify
  // non-overlapping section extents during staging so no accepted map can fail
  // or hang in services/processor.
  decodeValidatedMap(validated, null, null, null);
  return validated.metadata;
}

/**
 * Decodes Base64 VLQ integers from `input` starting at `startIndex`.
 * Throws ArtifactValidationError on malformed, truncated, or overflowing sequences.
 */
export function decodeVlqSegment(input: string, startIndex: number, endIndex: number): number[] {
  const values: number[] = [];
  let index = startIndex;

  while (index < endIndex) {
    let result = 0;
    let multiplier = 1;
    let continuation = true;

    while (continuation) {
      if (index >= endIndex) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          'Truncated VLQ sequence in mappings.',
        );
      }
      const code = input.charCodeAt(index);
      index += 1;
      const digit = code < 128 ? BASE64_DECODE[code] : -1;
      if (digit === undefined || digit === -1) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          'Invalid Base64 VLQ digit in mappings.',
        );
      }
      continuation = (digit & 32) !== 0;
      const chunk = digit & 31;
      result += chunk * multiplier;
      multiplier *= 32;
      if (multiplier > 0x4000_0000 && continuation) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          'VLQ integer overflow in mappings.',
        );
      }
      if (!Number.isSafeInteger(result) || result > 0xffff_ffff) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          'VLQ integer overflow in mappings.',
        );
      }
    }

    const isNegative = result % 2 === 1;
    const magnitude = Math.floor(result / 2);
    values.push(isNegative ? -magnitude : magnitude);
  }

  return values;
}

interface DecodedSegment {
  readonly genCol: number;
  readonly sourceIndex: number; // -1 if unmapped
  readonly origLine: number; // 0-based
  readonly origCol: number; // 0-based
  readonly nameIndex: number; // -1 if absent
}

function resolveSourceName(sourceRoot: string | undefined, source: string): string {
  if (!sourceRoot || sourceRoot.length === 0) return source;
  if (source.startsWith('/') || source.includes('://')) return source;
  return sourceRoot.endsWith('/') ? `${sourceRoot}${source}` : `${sourceRoot}/${source}`;
}

interface DecodedExtent {
  readonly endLine: number;
  readonly endColumn: number;
  readonly lastLineHasSegment: boolean;
  readonly semicolonCount: number;
}

interface SourceMapSectionIndex {
  readonly offsetLine: number;
  readonly offsetColumn: number;
  readonly lines: ReadonlyMap<number, readonly DecodedSegment[]>;
}

function decodeMappingsIntoLines(
  map: RawSourceMapV3,
  lineOffset: number,
  columnOffset: number,
  sourceBase: number,
  nameBase: number,
  lines: Map<number, DecodedSegment[]> | null,
): DecodedExtent {
  const mappings = map.mappings;
  let generatedLine = lineOffset;
  let generatedColumn = columnOffset;
  let maxColumnOnLine = columnOffset;
  let lastLineHasSegment = false;
  let semicolonCount = 0;
  let sourceIndex = 0;
  let originalLine = 0;
  let originalColumn = 0;
  let nameIndex = 0;

  let index = 0;
  const length = mappings.length;

  while (index <= length) {
    let segEnd = index;
    while (segEnd < length) {
      const ch = mappings.charCodeAt(segEnd);
      if (ch === 44 /* , */ || ch === 59 /* ; */) break;
      segEnd += 1;
    }

    if (segEnd > index) {
      const fields = decodeVlqSegment(mappings, index, segEnd);
      if (fields.length !== 1 && fields.length !== 4 && fields.length !== 5) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          `Invalid VLQ segment field count (${fields.length}); expected 1, 4, or 5.`,
        );
      }

      generatedColumn += fields[0] ?? 0;
      if (
        !Number.isSafeInteger(generatedColumn) ||
        generatedColumn < 0 ||
        generatedColumn > MAX_SOURCE_MAP_COORDINATE
      ) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          `Source map generated column must be within 0..${MAX_SOURCE_MAP_COORDINATE}.`,
        );
      }
      if (!lastLineHasSegment || generatedColumn > maxColumnOnLine) {
        maxColumnOnLine = generatedColumn;
      }
      lastLineHasSegment = true;

      let segment: DecodedSegment;
      if (fields.length >= 4) {
        sourceIndex += fields[1] ?? 0;
        originalLine += fields[2] ?? 0;
        originalColumn += fields[3] ?? 0;
        if (sourceIndex < 0 || sourceIndex >= map.sources.length) {
          throw new ArtifactValidationError(
            'invalid_source_map',
            'Source map segment references an out-of-range source index.',
          );
        }
        if (
          !Number.isSafeInteger(originalLine) ||
          originalLine < 0 ||
          originalLine > MAX_SOURCE_MAP_COORDINATE
        ) {
          throw new ArtifactValidationError(
            'invalid_source_map',
            `Source map original line must be within 0..${MAX_SOURCE_MAP_COORDINATE}.`,
          );
        }
        if (
          !Number.isSafeInteger(originalColumn) ||
          originalColumn < 0 ||
          originalColumn > MAX_SOURCE_MAP_COORDINATE
        ) {
          throw new ArtifactValidationError(
            'invalid_source_map',
            `Source map original column must be within 0..${MAX_SOURCE_MAP_COORDINATE}.`,
          );
        }
        let resolvedNameIdx = -1;
        if (fields.length === 5) {
          nameIndex += fields[4] ?? 0;
          if (nameIndex < 0 || nameIndex >= map.names.length) {
            throw new ArtifactValidationError(
              'invalid_source_map',
              'Source map segment references an out-of-range name index.',
            );
          }
          resolvedNameIdx = nameBase + nameIndex;
        }
        segment = {
          genCol: generatedColumn,
          sourceIndex: sourceBase + sourceIndex,
          origLine: originalLine,
          origCol: originalColumn,
          nameIndex: resolvedNameIdx,
        };
      } else {
        segment = {
          genCol: generatedColumn,
          sourceIndex: -1,
          origLine: -1,
          origCol: -1,
          nameIndex: -1,
        };
      }

      if (lines !== null) {
        let bucket = lines.get(generatedLine);
        if (bucket === undefined) {
          bucket = [];
          lines.set(generatedLine, bucket);
        }
        bucket.push(segment);
      }
    }

    if (segEnd >= length) break;
    const sep = mappings.charCodeAt(segEnd);
    index = segEnd + 1;
    if (sep === 59 /* ; */) {
      generatedLine += 1;
      semicolonCount += 1;
      if (generatedLine > MAX_SOURCE_MAP_COORDINATE) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          `Source map generated line exceeds ${MAX_SOURCE_MAP_COORDINATE}.`,
        );
      }
      generatedColumn = 0;
      maxColumnOnLine = 0;
      lastLineHasSegment = false;
    }
  }

  return {
    endLine: generatedLine,
    endColumn: maxColumnOnLine,
    lastLineHasSegment,
    semicolonCount,
  };
}

function decodeValidatedMap(
  validated: ReturnType<typeof validateParsedMap>,
  sectionsOut: SourceMapSectionIndex[] | null,
  sources: string[] | null,
  names: string[] | null,
): void {
  if (validated.kind === 'regular') {
    if (sources !== null && names !== null) {
      for (const source of validated.map.sources) {
        sources.push(resolveSourceName(validated.map.sourceRoot, source));
      }
      for (const name of validated.map.names) {
        names.push(name);
      }
    }
    const sectionLines = sectionsOut === null ? null : new Map<number, DecodedSegment[]>();
    decodeMappingsIntoLines(validated.map, 0, 0, 0, 0, sectionLines);
    if (sectionsOut !== null && sectionLines !== null) {
      sectionsOut.push({ offsetLine: 0, offsetColumn: 0, lines: sectionLines });
    }
    return;
  }

  let prevOffsetLine = -1;
  let prevOffsetCol = -1;
  let prevExtent: DecodedExtent | undefined;
  for (const section of validated.map.sections) {
    if (prevOffsetLine >= 0) {
      const strictlyAfterStart =
        section.offset.line > prevOffsetLine ||
        (section.offset.line === prevOffsetLine && section.offset.column > prevOffsetCol);
      if (!strictlyAfterStart) {
        throw new ArtifactValidationError(
          'invalid_source_map',
          'Indexed source map sections must have strictly increasing non-overlapping offsets.',
        );
      }
      if (prevExtent !== undefined) {
        if (prevExtent.lastLineHasSegment) {
          // Inclusive occupied coordinate: next section must start strictly after it.
          const afterInclusive =
            section.offset.line > prevExtent.endLine ||
            (section.offset.line === prevExtent.endLine &&
              section.offset.column > prevExtent.endColumn);
          if (!afterInclusive) {
            throw new ArtifactValidationError(
              'invalid_source_map',
              'Indexed source map sections overlap with a preceding section extent.',
            );
          }
        } else if (prevExtent.semicolonCount > 0) {
          // Trailing semicolon(s) ended on an empty line: (endLine, 0) is an exclusive boundary.
          if (section.offset.line < prevExtent.endLine) {
            throw new ArtifactValidationError(
              'invalid_source_map',
              'Indexed source map sections overlap with a preceding section extent.',
            );
          }
        }
      }
    }
    const sourceBase = sources?.length ?? 0;
    const nameBase = names?.length ?? 0;
    if (sources !== null && names !== null) {
      for (const source of section.map.sources) {
        sources.push(resolveSourceName(section.map.sourceRoot, source));
      }
      for (const name of section.map.names) {
        names.push(name);
      }
    }
    const sectionLines = sectionsOut === null ? null : new Map<number, DecodedSegment[]>();
    const extent = decodeMappingsIntoLines(
      section.map,
      section.offset.line,
      section.offset.column,
      sourceBase,
      nameBase,
      sectionLines,
    );
    if (sectionsOut !== null && sectionLines !== null) {
      sectionsOut.push({
        offsetLine: section.offset.line,
        offsetColumn: section.offset.column,
        lines: sectionLines,
      });
    }
    prevOffsetLine = section.offset.line;
    prevOffsetCol = section.offset.column;
    prevExtent = extent;
  }
}

export class SourceMapIndex {
  readonly #sources: readonly string[];
  readonly #names: readonly string[];
  readonly #sections: readonly SourceMapSectionIndex[];
  readonly approximateBytes: number;
  readonly debugId: string | undefined;

  constructor(options: {
    readonly sources: readonly string[];
    readonly names: readonly string[];
    readonly sections: readonly SourceMapSectionIndex[];
    readonly approximateBytes: number;
    readonly debugId?: string;
  }) {
    this.#sources = options.sources;
    this.#names = options.names;
    this.#sections = options.sections;
    this.approximateBytes = options.approximateBytes;
    this.debugId = options.debugId;
  }

  /**
   * Finds the original source location for a generated position.
   * Convention (Source Map v3): `line` is 1-based, `column` is 0-based.
   * Returned `line` is 1-based, returned `column` is 0-based.
   */
  originalPositionFor(position: {
    readonly line: number;
    readonly column: number;
  }): OriginalPosition | null {
    if (
      !Number.isInteger(position.line) ||
      position.line < 1 ||
      position.line > MAX_SOURCE_MAP_COORDINATE + 1 ||
      !Number.isInteger(position.column) ||
      position.column < 0 ||
      position.column > MAX_SOURCE_MAP_COORDINATE
    ) {
      return null;
    }
    const genLine = position.line - 1;
    const genCol = position.column;

    // ECMA-426: each section owns [section[i].offset, section[i+1].offset).
    let sectionLow = 0;
    let sectionHigh = this.#sections.length - 1;
    let sectionMatch = -1;
    while (sectionLow <= sectionHigh) {
      const mid = (sectionLow + sectionHigh) >> 1;
      const candidate = this.#sections[mid];
      if (
        candidate !== undefined &&
        (candidate.offsetLine < genLine ||
          (candidate.offsetLine === genLine && candidate.offsetColumn <= genCol))
      ) {
        sectionMatch = mid;
        sectionLow = mid + 1;
      } else {
        sectionHigh = mid - 1;
      }
    }
    if (sectionMatch === -1) return null;
    const owningSection = this.#sections[sectionMatch];
    if (owningSection === undefined) return null;

    const lineSegments = owningSection.lines.get(genLine);
    if (lineSegments === undefined || lineSegments.length === 0) return null;

    let low = 0;
    let high = lineSegments.length - 1;
    let match = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const candidate = lineSegments[mid];
      if (candidate !== undefined && candidate.genCol <= genCol) {
        match = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (match === -1) return null;
    const segment = lineSegments[match];
    if (segment === undefined || segment.sourceIndex < 0) return null;
    const source = this.#sources[segment.sourceIndex];
    if (
      source === undefined ||
      source.length === 0 ||
      segment.origLine < 0 ||
      segment.origCol < 0
    ) {
      return null;
    }
    const rawName = segment.nameIndex >= 0 ? this.#names[segment.nameIndex] : undefined;
    const name = rawName !== undefined && rawName.length > 0 ? rawName : undefined;
    return {
      source,
      line: segment.origLine + 1,
      column: segment.origCol,
      ...(name === undefined ? {} : { name }),
    };
  }
}

/**
 * Parses a validated Source Map v3 JSON string into a compact lookup index.
 * `sourcesContent` is intentionally discarded and never retained in memory.
 */
export function parseSourceMapV3(
  jsonText: string,
  limits: Partial<SourceMapValidationLimits> = {},
): SourceMapIndex {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new ArtifactValidationError('invalid_source_map', 'Source map is not valid JSON.');
  }
  const effective: SourceMapValidationLimits = {
    maxSourceCount: limits.maxSourceCount ?? DEFAULT_ARTIFACT_LIMITS.maxSourceCount,
    maxMappingTokenCount:
      limits.maxMappingTokenCount ?? DEFAULT_ARTIFACT_LIMITS.maxMappingTokenCount,
    maxSectionCount: limits.maxSectionCount ?? DEFAULT_ARTIFACT_LIMITS.maxSectionCount,
    maxDebugIdLength: limits.maxDebugIdLength ?? DEFAULT_ARTIFACT_LIMITS.maxDebugIdLength,
  };
  const validated = validateParsedMap(parsed, effective);
  const sources: string[] = [];
  const names: string[] = [];
  const sections: SourceMapSectionIndex[] = [];

  decodeValidatedMap(validated, sections, sources, names);

  let segmentCount = 0;
  let lineBucketCount = 0;
  for (const section of sections) {
    lineBucketCount += section.lines.size;
    for (const bucket of section.lines.values()) {
      segmentCount += bucket.length;
      if (bucket.length > 1) {
        // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 target predates toSorted.
        (bucket as DecodedSegment[]).sort((a, b) => a.genCol - b.genCol);
      }
    }
  }

  const stringBytes =
    sources.reduce((sum, value) => sum + value.length * 2, 0) +
    names.reduce((sum, value) => sum + value.length * 2, 0);
  const approximateBytes = Math.max(
    64,
    stringBytes + segmentCount * 40 + lineBucketCount * 32 + sections.length * 32,
  );

  return new SourceMapIndex({
    sources,
    names,
    sections,
    approximateBytes,
    ...(validated.metadata.debugId === undefined ? {} : { debugId: validated.metadata.debugId }),
  });
}

/**
 * Maps a single Error v1 stack frame using a SourceMapIndex.
 *
 * Column convention:
 * - Browser Error v1 stack frames report 1-based `line` and 1-based `column`.
 * - Source Map v3 expects 1-based `line` and 0-based `column`.
 * - This helper converts `max(0, column - 1)` for lookup and converts back
 *   `original.column + 1` for `originalColno` (1-based).
 */
export function mapStackFrame(
  index: SourceMapIndex,
  frame: {
    readonly filename?: string;
    readonly function?: string;
    readonly line?: number;
    readonly column?: number;
    readonly inApp?: boolean;
  },
): SymbolicatedStackFrame {
  if (frame.line === undefined || frame.line < 1) {
    return {
      ...(frame.inApp === undefined ? {} : { inApp: frame.inApp }),
      mapped: false,
    };
  }
  const zeroBasedColumn = frame.column !== undefined && frame.column > 0 ? frame.column - 1 : 0;
  const resolved = index.originalPositionFor({ line: frame.line, column: zeroBasedColumn });
  if (resolved === null) {
    return {
      ...(frame.inApp === undefined ? {} : { inApp: frame.inApp }),
      mapped: false,
    };
  }
  const rawFunction = resolved.name ?? frame.function;
  const originalFunction =
    rawFunction !== undefined && rawFunction.length > 0 ? rawFunction : undefined;
  return {
    originalFilename: resolved.source,
    ...(originalFunction === undefined ? {} : { originalFunction }),
    originalLineno: resolved.line,
    originalColno: resolved.column + 1,
    ...(frame.inApp === undefined ? {} : { inApp: frame.inApp }),
    mapped: true,
  };
}

export interface SourceMapCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
}

export class SourceMapCache {
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #entries = new Map<string, SourceMapIndex>();
  #currentBytes = 0;

  constructor(options: SourceMapCacheOptions = {}) {
    this.#maxEntries = options.maxEntries ?? 64;
    this.#maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
    if (this.#maxEntries < 1 || this.#maxBytes < 1) {
      throw new Error('SourceMapCache limits must be positive.');
    }
  }

  static key(projectId: string, artifactId: string, sha256Checksum: string): string {
    return `${projectId}\0${artifactId}\0${sha256Checksum}`;
  }

  get size(): number {
    return this.#entries.size;
  }

  get byteSize(): number {
    return this.#currentBytes;
  }

  get(projectId: string, artifactId: string, sha256Checksum: string): SourceMapIndex | undefined {
    const cacheKey = SourceMapCache.key(projectId, artifactId, sha256Checksum);
    const entry = this.#entries.get(cacheKey);
    if (entry === undefined) return undefined;
    // Refresh LRU recency.
    this.#entries.delete(cacheKey);
    this.#entries.set(cacheKey, entry);
    return entry;
  }

  set(projectId: string, artifactId: string, sha256Checksum: string, index: SourceMapIndex): void {
    if (index.approximateBytes > this.#maxBytes) return;
    const cacheKey = SourceMapCache.key(projectId, artifactId, sha256Checksum);
    const previous = this.#entries.get(cacheKey);
    if (previous !== undefined) {
      this.#entries.delete(cacheKey);
      this.#currentBytes -= previous.approximateBytes;
    }
    while (
      this.#entries.size >= this.#maxEntries ||
      this.#currentBytes + index.approximateBytes > this.#maxBytes
    ) {
      const oldestKey = this.#entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.#entries.get(oldestKey);
      this.#entries.delete(oldestKey);
      if (oldest !== undefined) this.#currentBytes -= oldest.approximateBytes;
    }
    this.#entries.set(cacheKey, index);
    this.#currentBytes += index.approximateBytes;
  }

  clear(): void {
    this.#entries.clear();
    this.#currentBytes = 0;
  }
}
