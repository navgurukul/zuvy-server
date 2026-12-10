// What an uploaded test file contains, and how it is turned into exactly the
// text the judge sends (docs/test-case-upload.md, "Test files").
//
// Every question is a function question with a signature: parameter names and
// types, and the output type. The admin declares it when an upload session
// starts (it must match the question's inline tests, if it has any). The
// starter code reads ONE LINE PER PARAMETER and prints JSON compactly, so:
//   .in  = the values in parameter order. A JSON-typed value may be pretty-
//          printed over many lines; it is compacted to one line. A number,
//          boolean, character or string value takes exactly one line.
//   .out = the expected output; JSON output is compacted, other text is kept.
// Every value is checked against its declared type. The result ("canonical"
// text) is byte for byte what the judge builds for inline tests
// (JSON.stringify per JSON value, lines joined by "\n").

import { createHash } from 'crypto';
import { TestFileError } from './test-files.errors';
import type { TestFilesConfig } from './test-files.config';

/** Types written as one line of text (sent with toString() for inline tests). */
export const PRIMITIVE_TYPES = [
  'int',
  'long',
  'short',
  'byte',
  'float',
  'double',
  'str',
  'char',
  'bool',
];
/** Types written as JSON (sent with JSON.stringify; formatForJavaStrict for Java). */
export const JSON_TYPES = [
  'arrayOfnum',
  'arrayOfStr',
  'arrayOfChar',
  'arrayOfObj',
  'object',
  'map',
  'jsonType',
];
export const SUPPORTED_TYPES = [...PRIMITIVE_TYPES, ...JSON_TYPES];
/** Judge0 language id that gets the Java-specific value format. */
export const JAVA_LANGUAGE_ID = 96;
/** Most parameters a question may declare. */
export const MAX_PARAMETERS = 20;

export const isJsonType = (type: string) => JSON_TYPES.includes(type);
export const isPrimitiveType = (type: string) => PRIMITIVE_TYPES.includes(type);

/** How each type is described in error messages. */
export const TYPE_LABELS: Record<string, string> = {
  int: 'a 32-bit integer',
  long: 'a 64-bit integer',
  short: 'an integer from -32768 to 32767',
  byte: 'an integer from -128 to 127',
  float: 'a number',
  double: 'a number',
  str: 'a line of text',
  char: 'a single character',
  bool: 'true or false',
  arrayOfnum: 'a JSON array of numbers',
  arrayOfStr: 'a JSON array of strings',
  arrayOfChar: 'a JSON array of single characters',
  arrayOfObj: 'a JSON array of objects',
  object: 'a JSON object',
  map: 'a JSON object',
  jsonType: 'a JSON value',
};

const INTEGER_RANGES: Record<string, [bigint, bigint]> = {
  int: [-(BigInt(2) ** BigInt(31)), BigInt(2) ** BigInt(31) - BigInt(1)],
  long: [-(BigInt(2) ** BigInt(63)), BigInt(2) ** BigInt(63) - BigInt(1)],
  short: [BigInt(-32768), BigInt(32767)],
  byte: [BigInt(-128), BigInt(127)],
};

export interface Signature {
  inputs: { name: string; type: string }[];
  output: string;
}

export type NumericHints = Record<string, 'double'>;

/** Metadata of one uploaded file, as kept in an upload session. */
export interface FileMeta {
  sha256: string;
  bytes: number;
  preview: string;
  rawBytes?: number | null;
  rawSha256?: string | null;
  warnings?: string[];
  numericHints?: NumericHints;
  uploadedAt?: string;
  fromVersion?: number;
}

/** One test of a published version. */
export interface TestEntry {
  name: string;
  in: { sha256: string; bytes: number; preview: string };
  out: { sha256: string; bytes: number; preview: string };
}

// ---------------------------------------------------------------- signature

/** The signature a question's first inline test defines, or null without one. */
export function signatureOf(
  firstTest: { inputs?: unknown; expectedOutput?: unknown } | null | undefined,
): Signature | null {
  if (!firstTest || !Array.isArray(firstTest.inputs)) return null;
  const output = (firstTest.expectedOutput as any)?.parameterType;
  return {
    inputs: firstTest.inputs.map((input: any) => ({
      name: String(input?.parameterName ?? ''),
      type: String(input?.parameterType ?? ''),
    })),
    output: output === undefined || output === null ? '' : String(output),
  };
}

export const PARAMETER_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * Checks a signature the admin declared: parameter names are identifiers (the
 * starter code uses them), unique, and every type is one the judge supports.
 */
export function validateSignature(signature: Signature): Signature {
  const problems: string[] = [];
  const inputs = Array.isArray(signature?.inputs) ? signature.inputs : null;
  if (!inputs) problems.push('inputs must be a list of { name, type }');
  if (inputs && inputs.length < 1) problems.push('at least 1 parameter');
  if (inputs && inputs.length > MAX_PARAMETERS) {
    problems.push(`at most ${MAX_PARAMETERS} parameters`);
  }
  const seen = new Set<string>();
  (inputs ?? []).forEach((input, index) => {
    const name = input?.name;
    if (typeof name !== 'string' || !PARAMETER_NAME_RE.test(name)) {
      problems.push(
        `parameter ${index + 1}: the name must start with a letter or _ and use only letters, digits and _ (got ${JSON.stringify(name ?? null)})`,
      );
    } else if (seen.has(name)) {
      problems.push(`parameter ${index + 1}: the name ${name} is used twice`);
    } else {
      seen.add(name);
    }
    if (!SUPPORTED_TYPES.includes(input?.type)) {
      problems.push(
        `parameter ${index + 1}: unsupported type ${JSON.stringify(input?.type ?? null)}`,
      );
    }
  });
  if (!SUPPORTED_TYPES.includes(signature?.output)) {
    problems.push(
      `unsupported output type ${JSON.stringify(signature?.output ?? null)}`,
    );
  }
  if (problems.length) {
    throw new TestFileError(
      'INVALID_SIGNATURE',
      `The declared parameters are not valid: ${problems.join('; ')}. Supported types: ${SUPPORTED_TYPES.join(', ')}`,
      { problems, supportedTypes: SUPPORTED_TYPES },
    );
  }
  return {
    inputs: inputs.map((input) => ({ name: input.name, type: input.type })),
    output: signature.output,
  };
}

export function sameSignature(
  a: Signature | null,
  b: Signature | null,
): boolean {
  if (!a || !b) return false;
  const plain = (s: Signature) =>
    JSON.stringify({
      inputs: s.inputs.map((i) => [i.name, i.type]),
      output: s.output,
    });
  return plain(a) === plain(b);
}

// ---------------------------------------------------------------- names

export const FILE_NAME_RE = /^([A-Za-z0-9][A-Za-z0-9_-]{0,63})\.(in|out)$/;

export function parseFileName(fileName: string): {
  test: string;
  kind: 'in' | 'out';
} {
  const match = FILE_NAME_RE.exec(fileName ?? '');
  if (!match) {
    const shown = String(fileName ?? '').slice(0, 80);
    throw new TestFileError(
      'INVALID_FILE_NAME',
      `File names look like 01.in or 01.out: letters, digits, _ or -, at most 64 before the extension (got "${shown}")`,
      { fileName: shown },
    );
  }
  return { test: match[1], kind: match[2] as 'in' | 'out' };
}

/** Natural order: "2" before "10". */
export const naturalCompare = (a: string, b: string) =>
  a.localeCompare(b, 'en', { numeric: true });

// ---------------------------------------------------------------- text

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function preview(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Strict UTF-8 decode, byte-order mark removed, CRLF/CR turned into LF. */
export function decodeText(
  raw: Buffer,
  fileName: string,
): { text: string; warnings: string[] } {
  const warnings: string[] = [];
  let bytes = raw;
  if (
    raw.length >= 3 &&
    raw[0] === 0xef &&
    raw[1] === 0xbb &&
    raw[2] === 0xbf
  ) {
    bytes = raw.subarray(3);
    warnings.push('BOM_REMOVED');
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    throw new TestFileError('NOT_UTF8', `${fileName} is not valid UTF-8 text`, {
      fileName,
    });
  }
  if (text.includes('\r')) {
    text = text.replace(/\r\n?/g, '\n');
    warnings.push('CRLF_CONVERTED');
  }
  return { text, warnings };
}

export function lineAndColumn(
  text: string,
  offset: number,
): { line: number; column: number } {
  let line = 1;
  let lastNewline = -1;
  for (
    let i = text.indexOf('\n');
    i !== -1 && i < offset;
    i = text.indexOf('\n', i + 1)
  ) {
    line++;
    lastNewline = i;
  }
  return { line, column: offset - lastNewline };
}

const isWhitespace = (code: number) =>
  code === 32 || code === 9 || code === 10 || code === 13;

function skipWhitespace(text: string, pos: number): number {
  while (pos < text.length && isWhitespace(text.charCodeAt(pos))) pos++;
  return pos;
}

// ---------------------------------------------------------------- JSON

/** Index of the closing quote of the string that opens at `start`, or -1. */
function closingQuote(text: string, start: number): number {
  for (let i = start + 1; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 92)
      i++; // backslash: skip the escaped character
    else if (code === 34) return i;
  }
  return -1;
}

/**
 * End (exclusive) of the JSON value that starts at `start` (a non-whitespace
 * character), or -1 if it never closes. Only finds the boundary; JSON.parse
 * decides whether the value is valid.
 */
export function scanJsonEnd(text: string, start: number): number {
  const first = text.charCodeAt(start);
  if (first === 123 || first === 91) {
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code === 34) {
        i = closingQuote(text, i);
        if (i < 0) return -1;
      } else if (code === 123 || code === 91) {
        depth++;
      } else if (code === 125 || code === 93) {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    return -1;
  }
  if (first === 34) {
    const end = closingQuote(text, start);
    return end < 0 ? -1 : end + 1;
  }
  let i = start;
  while (i < text.length && !isWhitespace(text.charCodeAt(i))) i++;
  return i;
}

/**
 * Where the JSON value in text[start, end) first goes wrong, with a reason, or
 * null if no problem is found. For error messages only (JSON.parse decides).
 */
export function findJsonError(
  text: string,
  start: number,
  end: number,
): { offset: number; reason: string } | null {
  let i = start;
  const at = () => (i < end ? text[i] : '');
  const fail = (reason: string): never => {
    throw { jsonErrorOffset: Math.min(i, end), reason };
  };
  const ws = () => {
    while (i < end && isWhitespace(text.charCodeAt(i))) i++;
  };
  const digits = () => {
    const from = i;
    while (i < end && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
    return i - from;
  };
  const number = () => {
    if (at() === '-') i++;
    if (at() === '0') i++;
    else if (digits() === 0) fail('expected a digit');
    if (at() === '.') {
      i++;
      if (digits() === 0) fail('expected a digit after the decimal point');
    }
    if (at() === 'e' || at() === 'E') {
      i++;
      if (at() === '+' || at() === '-') i++;
      if (digits() === 0) fail('expected a digit in the exponent');
    }
  };
  const string = () => {
    i++;
    while (i < end) {
      const code = text.charCodeAt(i);
      if (code === 34) {
        i++;
        return;
      }
      if (code === 92) {
        const next = i + 1 < end ? text[i + 1] : '';
        if (next === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(i + 2, Math.min(end, i + 6))))
            fail('bad \\u escape');
          i += 6;
        } else if (next !== '' && '"\\/bfnrt'.includes(next)) {
          i += 2;
        } else {
          fail('bad escape in a string');
        }
        continue;
      }
      if (code < 32)
        fail('raw control character in a string (write \\n for a newline)');
      i++;
    }
    fail('the string never closes');
  };
  const value = (depth: number) => {
    if (depth > 1000) fail('nesting is too deep');
    ws();
    const ch = at();
    if (ch === '') return fail('a value is missing');
    if (ch === '{') {
      i++;
      ws();
      if (at() === '}') {
        i++;
        return;
      }
      for (;;) {
        ws();
        if (at() !== '"') fail('expected a property name in double quotes');
        string();
        ws();
        if (at() !== ':') fail("expected ':' after the property name");
        i++;
        value(depth + 1);
        ws();
        if (at() === ',') {
          i++;
          continue;
        }
        if (at() === '}') {
          i++;
          return;
        }
        fail("expected ',' or '}'");
      }
    }
    if (ch === '[') {
      i++;
      ws();
      if (at() === ']') {
        i++;
        return;
      }
      for (;;) {
        value(depth + 1);
        ws();
        if (at() === ',') {
          i++;
          continue;
        }
        if (at() === ']') {
          i++;
          return;
        }
        fail("expected ',' or ']'");
      }
    }
    if (ch === '"') return string();
    if (ch === '-' || (ch >= '0' && ch <= '9')) return number();
    for (const literal of ['true', 'false', 'null']) {
      if (i + literal.length <= end && text.startsWith(literal, i)) {
        i += literal.length;
        return;
      }
    }
    fail('unexpected character');
  };
  try {
    value(0);
    ws();
    if (i < end) fail('unexpected text after the value');
    return null;
  } catch (err: any) {
    if (err && typeof err.jsonErrorOffset === 'number') {
      return { offset: err.jsonErrorOffset, reason: err.reason };
    }
    if (err instanceof RangeError) return null; // absurdly deep nesting: no position
    throw err;
  }
}

/** Parses the JSON value starting at `start`; a clear error with line and column if it is not valid. */
function parseJsonAt(
  text: string,
  start: number,
  fileName: string,
  parameter?: string,
): { value: unknown; end: number } {
  const end = scanJsonEnd(text, start);
  if (end > start) {
    try {
      return { value: JSON.parse(text.slice(start, end)), end };
    } catch {
      // located below
    }
  }
  const problem = findJsonError(text, start, end > start ? end : text.length);
  const { line, column } = lineAndColumn(
    text,
    problem ? problem.offset : start,
  );
  const what = parameter ? ` in the value of ${parameter}` : '';
  throw new TestFileError(
    'INVALID_JSON',
    `${fileName}: invalid JSON${what} at line ${line}, column ${column}` +
      (problem ? ` (${problem.reason})` : ''),
    { fileName, line, column, ...(parameter ? { parameter } : {}) },
  );
}

/** True if any number inside the value is not an integer. */
export function hasNonInteger(value: unknown): boolean {
  if (typeof value === 'number') return !Number.isInteger(value);
  if (Array.isArray(value)) return value.some(hasNonInteger);
  return false;
}

// ---------------------------------------------------------------- types

const INT_RE = /^[+-]?\d+$/;
const FLOAT_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;
const BOOL_RE = /^(true|false)$/i;

const isPlainObject = (value: unknown) =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isOneCharacter = (value: string) => [...value].length === 1;

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'string')
    return `the text ${JSON.stringify(value.slice(0, 30))}`;
  return `${typeof value} ${String(value).slice(0, 30)}`;
}

/**
 * The value of a one-line type as it is sent to the program (trimmed numbers,
 * lower-case booleans), or null if `raw` is not a value of that type.
 */
export function primitiveValue(type: string, raw: string): string | null {
  if (type === 'str') return raw;
  if (type === 'char') return isOneCharacter(raw) ? raw : null;
  const trimmed = raw.trim();
  if (INTEGER_RANGES[type]) {
    if (!INT_RE.test(trimmed)) return null;
    const value = BigInt(trimmed);
    const [low, high] = INTEGER_RANGES[type];
    return value >= low && value <= high ? trimmed : null;
  }
  if (type === 'float' || type === 'double') {
    return FLOAT_RE.test(trimmed) ? trimmed : null;
  }
  if (type === 'bool') {
    return BOOL_RE.test(trimmed) ? trimmed.toLowerCase() : null;
  }
  return null;
}

/** Why a parsed JSON value does not fit a JSON type, or null if it does. */
export function jsonTypeProblem(type: string, value: unknown): string | null {
  if (type === 'jsonType') return null;
  if (type === 'object' || type === 'map') {
    return isPlainObject(value) ? null : `got ${describeValue(value)}`;
  }
  const element: Record<string, (v: unknown) => boolean> = {
    arrayOfnum: (v) => typeof v === 'number',
    arrayOfStr: (v) => typeof v === 'string',
    arrayOfChar: (v) => typeof v === 'string' && isOneCharacter(v),
    arrayOfObj: isPlainObject,
  };
  if (!element[type]) return `unsupported type ${type}`;
  if (!Array.isArray(value)) return `got ${describeValue(value)}`;
  const bad = value.findIndex((v) => !element[type](v));
  return bad < 0 ? null : `element ${bad} is ${describeValue(value[bad])}`;
}

/**
 * Why the values of an inline test case don't fit their types, by the rules
 * uploaded files follow, or null if they all do. A simple value is checked as
 * the one line of text the judge sends for it (inlineCase), so 5 and "5" are
 * both a valid int.
 */
export function inlineValueProblem(test: {
  inputs?: unknown;
  expectedOutput?: unknown;
}): string | null {
  const problemOf = (type: unknown, value: unknown, isOutput: boolean) => {
    if (typeof type !== 'string' || !SUPPORTED_TYPES.includes(type)) {
      return `has the unsupported type ${JSON.stringify(type ?? null)}`;
    }
    const wanted = `should be ${TYPE_LABELS[type]}`;
    if (isJsonType(type)) {
      const problem =
        value === undefined ? 'it is empty' : jsonTypeProblem(type, value);
      return problem ? `${wanted} (${problem})` : null;
    }
    if (value === undefined || value === null) return `${wanted} (it is empty)`;
    if (typeof value === 'object') {
      return `${wanted} (got ${describeValue(value)})`;
    }
    const text = String(value);
    if (text.length === 0) return `${wanted} (it is empty)`;
    // Inputs are sent one per line; only a text expected output may span lines.
    if (/[\r\n]/.test(text) && !(isOutput && type === 'str')) {
      return `${wanted} (it has more than one line)`;
    }
    return primitiveValue(type, text) === null
      ? `${wanted} (got ${JSON.stringify(text.slice(0, 40))})`
      : null;
  };
  for (const input of Array.isArray(test?.inputs) ? test.inputs : []) {
    const problem = problemOf(
      input?.parameterType,
      input?.parameterValue,
      false,
    );
    if (problem) return `${input?.parameterName ?? 'an input'} ${problem}`;
  }
  const output = test?.expectedOutput as any;
  const problem = problemOf(
    output?.parameterType,
    output?.parameterValue,
    true,
  );
  return problem ? `the expected output ${problem}` : null;
}

/**
 * Stands in for the test case of a result whose inline test case was deleted
 * since: the input and expected output it was judged with, in the shape of an
 * inline test case. Pages that read `result.testCases.inputs` keep working
 * (the frontend does so without a null check). `id` is null, and a result
 * stored before inputs were kept gets no inputs and an empty expected output.
 */
export function judgedTestCase(result: {
  stdIn?: string | null;
  expectedOutput?: string | null;
}) {
  const stdIn = result.stdIn ?? null;
  return {
    id: null,
    inputs:
      stdIn === null
        ? []
        : [
            {
              parameterName: 'input',
              parameterType: 'str',
              parameterValue: stdIn,
            },
          ],
    expectedOutput: {
      parameterType: 'str',
      parameterValue: result.expectedOutput ?? '',
    },
  };
}

function badValue(
  fileName: string,
  parameter: string,
  type: string,
  line: number,
  detail: string,
): TestFileError {
  return new TestFileError(
    'BAD_VALUE',
    `${fileName}: line ${line}: ${parameter} should be ${TYPE_LABELS[type] ?? type} (${detail})`,
    { fileName, parameter, expectedType: type, line },
  );
}

// ---------------------------------------------------------------- canonical form

export interface Canonical {
  text: string;
  numericHints: NumericHints;
  /** A JSON value was re-serialized (whitespace removed or normalized). */
  jsonCompacted: boolean;
}

function wrongCount(
  fileName: string,
  signature: Signature,
  found: number | 'more',
): TestFileError {
  const expected = signature.inputs.length;
  const names =
    signature.inputs.map((i) => `${i.name} (${i.type})`).join(', ') || 'none';
  const message =
    found === 'more'
      ? `${fileName} has more values than the question's ${expected} parameter(s): ${names}`
      : `${fileName} has ${found} value(s); the question takes ${expected}: ${names}`;
  return new TestFileError('WRONG_VALUE_COUNT', message, {
    fileName,
    expected,
    found,
  });
}

/**
 * The canonical stdin of a .in file: one line per parameter, as the judge
 * sends it. Every value must match its declared type.
 */
export function canonicalInput(
  text: string,
  signature: Signature,
  fileName = 'file.in',
): Canonical {
  const lines: string[] = [];
  const numericHints: NumericHints = {};
  let jsonCompacted = false;
  let pos = 0;
  const atLineStart = () => pos === 0 || text[pos - 1] === '\n';
  const nextLineStart = (from: number) => {
    const newline = text.indexOf('\n', from);
    return newline === -1 ? text.length : newline + 1;
  };

  signature.inputs.forEach((parameter, index) => {
    if (isJsonType(parameter.type)) {
      pos = skipWhitespace(text, pos);
      if (pos >= text.length) throw wrongCount(fileName, signature, index);
      const { line } = lineAndColumn(text, pos);
      const { value, end } = parseJsonAt(text, pos, fileName, parameter.name);
      const problem = jsonTypeProblem(parameter.type, value);
      if (problem) {
        throw badValue(fileName, parameter.name, parameter.type, line, problem);
      }
      const compact = JSON.stringify(value);
      if (compact !== text.slice(pos, end)) jsonCompacted = true;
      if (parameter.type === 'arrayOfnum' && hasNonInteger(value)) {
        numericHints[parameter.name] = 'double';
      }
      lines.push(compact);
      pos = end;
      return;
    }
    // A one-line value starts on its own line, so finish the current line first.
    if (!atLineStart()) {
      const lineEnd = nextLineStart(pos);
      if (text.slice(pos, lineEnd).trim() !== '') {
        const { line } = lineAndColumn(text, pos);
        throw new TestFileError(
          'BAD_VALUE',
          `${fileName}: line ${line}: ${parameter.name} must start on a new line`,
          {
            fileName,
            parameter: parameter.name,
            expectedType: parameter.type,
            line,
          },
        );
      }
      pos = lineEnd;
    }
    if (parameter.type !== 'str' && parameter.type !== 'char') {
      // Blank lines before a number or boolean are skipped.
      while (
        pos < text.length &&
        text.slice(pos, nextLineStart(pos)).trim() === ''
      ) {
        pos = nextLineStart(pos);
      }
    }
    if (pos >= text.length) throw wrongCount(fileName, signature, index);
    const lineEnd = nextLineStart(pos);
    const raw = text.slice(
      pos,
      text[lineEnd - 1] === '\n' ? lineEnd - 1 : lineEnd,
    );
    const { line } = lineAndColumn(text, pos);
    pos = lineEnd;
    // Every value is required: an empty line is not a valid text value.
    if (raw.length === 0) {
      throw badValue(
        fileName,
        parameter.name,
        parameter.type,
        line,
        'it is empty',
      );
    }
    const value = primitiveValue(parameter.type, raw);
    if (value === null) {
      throw badValue(
        fileName,
        parameter.name,
        parameter.type,
        line,
        `got ${JSON.stringify(raw.trim().slice(0, 40))}`,
      );
    }
    lines.push(value);
  });

  if (text.slice(pos).trim() !== '') {
    throw wrongCount(fileName, signature, 'more');
  }
  return { text: lines.join('\n'), numericHints, jsonCompacted };
}

/** The canonical expected output of a .out file, checked against the output type. */
export function canonicalOutput(
  text: string,
  signature: Signature,
  fileName = 'file.out',
): Canonical {
  const type = signature.output;
  if (isJsonType(type)) {
    const start = skipWhitespace(text, 0);
    if (start >= text.length) {
      throw new TestFileError(
        'INVALID_JSON',
        `${fileName} is empty; expected ${TYPE_LABELS[type]}`,
        { fileName, line: 1, column: 1 },
      );
    }
    const { line } = lineAndColumn(text, start);
    const { value, end } = parseJsonAt(text, start, fileName);
    const after = skipWhitespace(text, end);
    if (after < text.length) {
      const position = lineAndColumn(text, after);
      throw new TestFileError(
        'INVALID_JSON',
        `${fileName}: unexpected text after the JSON value at line ${position.line}, column ${position.column}`,
        { fileName, ...position },
      );
    }
    const problem = jsonTypeProblem(type, value);
    if (problem) throw badValue(fileName, 'the output', type, line, problem);
    const compact = JSON.stringify(value);
    return {
      text: compact,
      numericHints:
        type === 'arrayOfnum' && hasNonInteger(value)
          ? { $return: 'double' }
          : {},
      jsonCompacted: compact !== text.slice(start, end),
    };
  }
  if (type === 'str') {
    // Every value is required: an empty file is not an expected output.
    if (text.length === 0) {
      throw badValue(fileName, 'the output', type, 1, 'it is empty');
    }
    // Any text, several lines allowed; Judge0 ignores trailing whitespace.
    return {
      text: text.replace(/\s+$/, ''),
      numericHints: {},
      jsonCompacted: false,
    };
  }
  const raw = type === 'char' ? text.replace(/\n+$/, '') : text.trim();
  const value = raw.includes('\n') ? null : primitiveValue(type, raw);
  if (value === null) {
    const line =
      skipWhitespace(text, 0) < text.length
        ? lineAndColumn(text, skipWhitespace(text, 0)).line
        : 1;
    throw badValue(
      fileName,
      'the output',
      type,
      line,
      raw.includes('\n')
        ? 'it has more than one line'
        : `got ${JSON.stringify(raw.slice(0, 40))}`,
    );
  }
  return { text: value, numericHints: {}, jsonCompacted: false };
}

// ---------------------------------------------------------------- per language

/**
 * Java's value format: JSON with no quotes around text values. Objects keep
 * their braces: the Java starter code's parser knows an object only by them
 * (without them an object reached the student's function as plain text).
 */
export function formatForJavaStrict(jsData: any): any {
  if (Array.isArray(jsData)) {
    return `[${jsData.map((item) => formatForJavaStrict(item)).join(',')}]`;
  } else if (typeof jsData === 'object' && jsData !== null) {
    return `{${Object.entries(jsData)
      .map(([key, value]) => `"${key}":${formatForJavaStrict(value)}`)
      .join(',')}}`;
  } else {
    return jsData;
  }
}

// What Array.prototype.join makes of a value (null/undefined become '').
const joinable = (value: unknown) =>
  value === null || value === undefined ? '' : String(value);

/** The Java form of a canonical .in text (JSON lines through formatForJavaStrict). */
export function javaInput(canonical: string, signature: Signature): string {
  if (signature.inputs.length === 0) return canonical;
  return canonical
    .split('\n')
    .map((line, i) =>
      isJsonType(signature.inputs[i]?.type)
        ? joinable(formatForJavaStrict(JSON.parse(line)))
        : line,
    )
    .join('\n');
}

/** The Java form of a canonical .out text. */
export function javaOutput(canonical: string, signature: Signature): string {
  return isJsonType(signature.output)
    ? joinable(formatForJavaStrict(JSON.parse(canonical)))
    : canonical;
}

/** stdin and expected output of an inline (JSONB) test, as the judge always built them. */
export function inlineCase(
  testCase: { inputs: any[]; expectedOutput: any },
  languageId: number,
): { stdin: string; expected: string } {
  const java = Number(languageId) === JAVA_LANGUAGE_ID;
  const input = testCase.inputs.map((parameter) => {
    if (isPrimitiveType(parameter.parameterType))
      return parameter.parameterValue.toString();
    if (isJsonType(parameter.parameterType)) {
      return java
        ? formatForJavaStrict(parameter.parameterValue)
        : JSON.stringify(parameter.parameterValue);
    }
    throw new Error(`Unsupported input type: ${parameter.parameterType}`);
  });
  const outputType = testCase.expectedOutput.parameterType;
  let expected: unknown;
  if (isPrimitiveType(outputType))
    expected = testCase.expectedOutput.parameterValue.toString();
  else if (isJsonType(outputType)) {
    expected = java
      ? formatForJavaStrict(testCase.expectedOutput.parameterValue)
      : JSON.stringify(testCase.expectedOutput.parameterValue);
  } else {
    throw new Error(`Unsupported output type: ${outputType}`);
  }
  return { stdin: input.join('\n'), expected: joinable(expected) };
}

// ---------------------------------------------------------------- commit

export function mergeNumericHints(
  list: (NumericHints | null | undefined)[],
): NumericHints {
  const merged: NumericHints = {};
  for (const hints of list) {
    for (const [name, kind] of Object.entries(hints ?? {}))
      if (kind === 'double') merged[name] = 'double';
  }
  return merged;
}

/**
 * Fake test cases that make the C++ starter code use double where an uploaded
 * test has decimals (generateCppTemplate infers int vs double from samples).
 */
export function hintSamples(hints: NumericHints | null | undefined): any[] {
  return Object.keys(hints ?? {}).map((name) =>
    name === '$return'
      ? { inputs: [], expectedOutput: { parameterValue: [0.5] } }
      : {
          inputs: [{ parameterName: name, parameterValue: [0.5] }],
          expectedOutput: {},
        },
  );
}

/** The starter-code parameters a signature describes (as inline tests carry them). */
export function templateParameters(signature: Signature) {
  return signature.inputs.map((input) => ({
    parameterName: input.name,
    parameterType: input.type,
  }));
}

/**
 * Pairs a session's files into tests and checks the set (commit checks):
 * every .in has a .out, no names differing only in case, the declared number
 * of tests (and at most maxTests), per-file and total sizes.
 */
export function pairFiles(
  files: Record<string, FileMeta>,
  limits: Pick<
    TestFilesConfig,
    'maxTests' | 'maxInBytes' | 'maxOutBytes' | 'maxTotalBytes'
  >,
  expectedCount?: number,
): { tests: TestEntry[]; totalBytes: number; numericHints: NumericHints } {
  const byTest = new Map<string, { in?: FileMeta; out?: FileMeta }>();
  for (const [fileName, meta] of Object.entries(files ?? {})) {
    const { test, kind } = parseFileName(fileName);
    const entry = byTest.get(test) ?? {};
    entry[kind] = meta;
    byTest.set(test, entry);
  }
  if (byTest.size === 0)
    throw new TestFileError('NO_TESTS', 'The upload has no test files');

  const missing: string[] = [];
  for (const [test, entry] of byTest) {
    if (!entry.in) missing.push(`${test}.in`);
    if (!entry.out) missing.push(`${test}.out`);
  }
  if (missing.length) {
    missing.sort(naturalCompare);
    throw new TestFileError(
      'UNPAIRED_FILES',
      `Every .in needs a .out with the same name; missing: ${missing.slice(0, 10).join(', ')}${missing.length > 10 ? ', …' : ''}`,
      { missing },
    );
  }

  const byLower = new Map<string, string>();
  const duplicates: string[][] = [];
  for (const test of byTest.keys()) {
    const other = byLower.get(test.toLowerCase());
    if (other) duplicates.push([other, test]);
    else byLower.set(test.toLowerCase(), test);
  }
  if (duplicates.length) {
    throw new TestFileError(
      'DUPLICATE_NAME',
      `Test names must differ by more than letter case: ${duplicates.map((d) => d.join(' / ')).join(', ')}`,
      { names: duplicates },
    );
  }

  if (byTest.size > limits.maxTests) {
    throw new TestFileError(
      'TOO_MANY_TESTS',
      `A version holds at most ${limits.maxTests} tests; this upload has ${byTest.size}`,
      { count: byTest.size, limit: limits.maxTests },
    );
  }
  if (expectedCount !== undefined && byTest.size !== expectedCount) {
    throw new TestFileError(
      'TEST_COUNT_MISMATCH',
      `The upload was started for ${expectedCount} test(s) but has ${byTest.size}; upload or remove tests until they match`,
      { expected: expectedCount, found: byTest.size },
    );
  }

  let totalBytes = 0;
  const tests: TestEntry[] = [];
  for (const name of [...byTest.keys()].sort(naturalCompare)) {
    const { in: input, out: output } = byTest.get(name);
    if (input.bytes > limits.maxInBytes) {
      throw new TestFileError(
        'IN_TOO_LARGE',
        `${name}.in is larger than ${limits.maxInBytes} bytes`,
        {
          fileName: `${name}.in`,
          bytes: input.bytes,
          limit: limits.maxInBytes,
        },
      );
    }
    if (output.bytes > limits.maxOutBytes) {
      throw new TestFileError(
        'OUT_TOO_LARGE',
        `${name}.out is larger than ${limits.maxOutBytes} bytes`,
        {
          fileName: `${name}.out`,
          bytes: output.bytes,
          limit: limits.maxOutBytes,
        },
      );
    }
    totalBytes += input.bytes + output.bytes;
    tests.push({
      name,
      in: { sha256: input.sha256, bytes: input.bytes, preview: input.preview },
      out: {
        sha256: output.sha256,
        bytes: output.bytes,
        preview: output.preview,
      },
    });
  }
  if (totalBytes > limits.maxTotalBytes) {
    throw new TestFileError(
      'TOTAL_TOO_LARGE',
      `All files together are ${totalBytes} bytes; the limit is ${limits.maxTotalBytes}`,
      { totalBytes, limit: limits.maxTotalBytes },
    );
  }
  const numericHints = mergeNumericHints(
    [...byTest.values()].flatMap((entry) => [
      entry.in.numericHints,
      entry.out.numericHints,
    ]),
  );
  return { tests, totalBytes, numericHints };
}
