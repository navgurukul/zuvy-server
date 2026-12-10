import { TestFileError } from './test-files.errors';
import {
  canonicalInput,
  canonicalOutput,
  decodeText,
  findJsonError,
  hintSamples,
  inlineCase,
  inlineValueProblem,
  javaInput,
  javaOutput,
  judgedTestCase,
  jsonTypeProblem,
  mergeNumericHints,
  naturalCompare,
  pairFiles,
  parseFileName,
  primitiveValue,
  sameSignature,
  sha256Hex,
  Signature,
  signatureOf,
  SUPPORTED_TYPES,
  templateParameters,
  validateSignature,
} from './test-files.format';
import { generateCppTemplate } from '../../../helpers/cpp/generateCpp';
import { generateTemplates } from '../../../helpers/index';

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof TestFileError) return err.errorCode;
    throw err;
  }
  return 'no error';
};
const errorOf = (fn: () => unknown): TestFileError => {
  try {
    fn();
  } catch (err) {
    return err as TestFileError;
  }
  throw new Error('expected an error');
};

const students = [
  { name: 'prem', age: 45, marks: [91.5, 78] },
  { name: 'asha', age: 17, marks: [] },
];
// An inline test as stored in zuvy_test_cases, and the same values as files.
const inlineTest = {
  inputs: [
    {
      parameterName: 'studentInfo',
      parameterType: 'jsonType',
      parameterValue: students,
    },
    { parameterName: 'age', parameterType: 'int', parameterValue: 45 },
    {
      parameterName: 'label',
      parameterType: 'str',
      parameterValue: 'top  students ',
    },
    {
      parameterName: 'nums',
      parameterType: 'arrayOfnum',
      parameterValue: [1, 2, 3],
    },
  ],
  expectedOutput: {
    parameterType: 'arrayOfStr',
    parameterValue: ['prem', 'a"b'],
  },
};
const sig: Signature = signatureOf(inlineTest);
const prettyIn = [
  JSON.stringify(students, null, 2),
  '45',
  'top  students ',
  '[',
  '  1,',
  '  2,',
  '  3',
  ']',
  '',
].join('\n');
const one = (type: string, output = 'int'): Signature => ({
  inputs: [{ name: 'v', type }],
  output,
});

describe('signature', () => {
  it('comes from the first inline test', () => {
    expect(sig).toEqual({
      inputs: [
        { name: 'studentInfo', type: 'jsonType' },
        { name: 'age', type: 'int' },
        { name: 'label', type: 'str' },
        { name: 'nums', type: 'arrayOfnum' },
      ],
      output: 'arrayOfStr',
    });
    expect(signatureOf(null)).toBeNull();
    expect(signatureOf({ inputs: 'x' })).toBeNull();
  });

  it('validates a declared signature', () => {
    expect(
      validateSignature({
        inputs: [
          { name: 'nums', type: 'arrayOfnum' },
          { name: 'k', type: 'long' },
        ],
        output: 'int',
      }),
    ).toEqual({
      inputs: [
        { name: 'nums', type: 'arrayOfnum' },
        { name: 'k', type: 'long' },
      ],
      output: 'int',
    });
    // 1 to 20 inputs: a question without inputs is not allowed.
    expect(codeOf(() => validateSignature({ inputs: [], output: 'str' }))).toBe(
      'INVALID_SIGNATURE',
    );
    const err = errorOf(() =>
      validateSignature({
        inputs: [
          { name: '1x', type: 'int' },
          { name: 'a', type: 'graph' },
          { name: 'a', type: 'int' },
        ],
        output: 'void',
      }),
    );
    expect(err.errorCode).toBe('INVALID_SIGNATURE');
    expect(err.status).toBe(422);
    expect((err.details.problems as string[]).length).toBe(4); // bad name, bad type, duplicate, bad output
    expect(
      codeOf(() => validateSignature({ inputs: undefined, output: 'int' })),
    ).toBe('INVALID_SIGNATURE');
    expect(
      codeOf(() =>
        validateSignature({
          inputs: Array.from({ length: 21 }, (_, i) => ({
            name: `p${i}`,
            type: 'int',
          })),
          output: 'int',
        }),
      ),
    ).toBe('INVALID_SIGNATURE');
  });

  it('compares names, types and output', () => {
    expect(sameSignature(sig, JSON.parse(JSON.stringify(sig)))).toBe(true);
    expect(sameSignature(sig, { ...sig, output: 'int' })).toBe(false);
    expect(sameSignature(sig, null)).toBe(false);
  });

  it('turns into starter-code parameters', () => {
    expect(templateParameters(one('arrayOfnum'))).toEqual([
      { parameterName: 'v', parameterType: 'arrayOfnum' },
    ]);
  });
});

describe('type checks', () => {
  it.each([
    ['int', '2147483647', '2147483647'],
    ['int', ' -2147483648 ', '-2147483648'],
    ['int', '2147483648', null],
    ['int', '4.5', null],
    ['long', '9223372036854775807', '9223372036854775807'],
    ['long', '9223372036854775808', null],
    ['short', '-32768', '-32768'],
    ['short', '32768', null],
    ['byte', '127', '127'],
    ['byte', '-129', null],
    ['float', '2.5e3', '2.5e3'],
    ['double', '-.5', '-.5'],
    ['double', '0x10', null],
    ['bool', 'True', 'true'],
    ['bool', 'yes', null],
    ['char', 'a', 'a'],
    ['char', 'ab', null],
    ['char', ' ', ' '],
    ['str', '  any text ', '  any text '],
  ])('%s %p -> %p', (type, raw, expected) => {
    expect(primitiveValue(type, raw)).toBe(expected);
  });

  it.each([
    ['arrayOfnum', [1, 2.5, -3], null],
    ['arrayOfnum', [1, '2'], 'element 1 is the text "2"'],
    ['arrayOfnum', { a: 1 }, 'got an object'],
    ['arrayOfStr', ['a', 'bc'], null],
    ['arrayOfStr', ['a', null], 'element 1 is null'],
    ['arrayOfChar', ['a', 'b'], null],
    ['arrayOfChar', ['a', 'bc'], 'element 1 is the text "bc"'],
    ['arrayOfObj', [{}, { a: 1 }], null],
    ['arrayOfObj', [{}, [1]], 'element 1 is an array'],
    ['object', { a: [1] }, null],
    ['object', [1], 'got an array'],
    ['map', null, 'got null'],
    ['jsonType', 'anything', null],
  ])('%s %j', (type, value, problem) => {
    expect(jsonTypeProblem(type, value)).toBe(problem);
  });

  it('supports every listed type', () => {
    expect(SUPPORTED_TYPES).toEqual([
      'int',
      'long',
      'short',
      'byte',
      'float',
      'double',
      'str',
      'char',
      'bool',
      'arrayOfnum',
      'arrayOfStr',
      'arrayOfChar',
      'arrayOfObj',
      'object',
      'map',
      'jsonType',
    ]);
  });
});

describe('file names', () => {
  it('parses NAME.in / NAME.out', () => {
    expect(parseFileName('01.in')).toEqual({ test: '01', kind: 'in' });
    expect(parseFileName('big_case-7.out')).toEqual({
      test: 'big_case-7',
      kind: 'out',
    });
  });

  it.each([
    '01.IN',
    '../01.in',
    '01.txt',
    '.in',
    '_a.in',
    'a b.in',
    `${'x'.repeat(65)}.in`,
    '',
  ])('refuses %p', (name) =>
    expect(codeOf(() => parseFileName(name))).toBe('INVALID_FILE_NAME'),
  );

  it('sorts naturally', () => {
    expect(['10', '2', '01', 'b', 'a'].sort(naturalCompare)).toEqual([
      '01',
      '2',
      '10',
      'a',
      'b',
    ]);
  });
});

describe('decodeText', () => {
  it('removes a BOM and turns CRLF/CR into LF', () => {
    const raw = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('a\r\nb\rc\n', 'utf8'),
    ]);
    expect(decodeText(raw, '01.in')).toEqual({
      text: 'a\nb\nc\n',
      warnings: ['BOM_REMOVED', 'CRLF_CONVERTED'],
    });
  });

  it('keeps clean UTF-8 untouched', () => {
    expect(decodeText(Buffer.from('नमस्ते ✓\n', 'utf8'), 'x.in')).toEqual({
      text: 'नमस्ते ✓\n',
      warnings: [],
    });
  });

  it('refuses invalid UTF-8', () => {
    expect(
      codeOf(() => decodeText(Buffer.from([0x61, 0xff, 0x62]), '01.in')),
    ).toBe('NOT_UTF8');
  });
});

describe('canonicalInput', () => {
  it('is byte for byte what the judge builds for the same inline test', () => {
    const result = canonicalInput(prettyIn, sig, '01.in');
    expect(result.text).toBe(inlineCase(inlineTest, 71).stdin);
    expect(result.jsonCompacted).toBe(true);
    expect(result.numericHints).toEqual({});
  });

  it('records decimals in numeric arrays for the C++ starter code', () => {
    const text = prettyIn.replace('  2,', '  2.5,');
    expect(canonicalInput(text, sig).numericHints).toEqual({ nums: 'double' });
  });

  it('leaves already-compact files unchanged', () => {
    const compact = inlineCase(inlineTest, 71).stdin;
    const result = canonicalInput(`${compact}\n`, sig);
    expect(result.text).toBe(compact);
    expect(result.jsonCompacted).toBe(false);
  });

  it('checks every value against its declared type', () => {
    const err = errorOf(() =>
      canonicalInput('[\n  1,\n  "two"\n]', one('arrayOfnum'), '05.in'),
    );
    expect(err.errorCode).toBe('BAD_VALUE');
    expect(err.details).toEqual({
      fileName: '05.in',
      parameter: 'v',
      expectedType: 'arrayOfnum',
      line: 1,
    });
    expect(err.message).toContain('a JSON array of numbers');
    expect(err.message).toContain('element 1 is the text "two"');
    expect(codeOf(() => canonicalInput('{"a": 1}', one('arrayOfObj')))).toBe(
      'BAD_VALUE',
    );
    expect(codeOf(() => canonicalInput('[1]', one('object')))).toBe(
      'BAD_VALUE',
    );
    expect(codeOf(() => canonicalInput('300', one('byte')))).toBe('BAD_VALUE');
    expect(codeOf(() => canonicalInput('ab', one('char')))).toBe('BAD_VALUE');
    expect(canonicalInput('["a", "b"]', one('arrayOfChar')).text).toBe(
      '["a","b"]',
    );
    expect(
      canonicalInput('{\n  "k": [1, {"x": null}]\n}', one('map')).text,
    ).toBe('{"k":[1,{"x":null}]}');
  });

  it('skips blank lines before numbers but not before strings or characters', () => {
    const s: Signature = {
      inputs: [
        { name: 'a', type: 'int' },
        { name: 'b', type: 'float' },
        { name: 'c', type: 'bool' },
      ],
      output: 'int',
    };
    expect(canonicalInput('\n 7 \n\n\n2.5e3\nTrue\n', s).text).toBe(
      '7\n2.5e3\ntrue',
    );
    const t: Signature = {
      inputs: [
        { name: 'a', type: 'int' },
        { name: 's', type: 'str' },
      ],
      output: 'int',
    };
    // A blank line is never skipped for a text value, and every value is
    // required, so an empty text value is refused.
    const empty = errorOf(() => canonicalInput('1\n\n', t, '03.in'));
    expect(empty.errorCode).toBe('BAD_VALUE');
    expect(empty.message).toBe(
      '03.in: line 2: s should be a line of text (it is empty)',
    );
    expect(canonicalInput('1\n \n', t).text).toBe('1\n ');
  });

  it('refuses an empty expected output of type str', () => {
    const s: Signature = {
      inputs: [{ name: 'a', type: 'int' }],
      output: 'str',
    };
    expect(codeOf(() => canonicalOutput('', s, '03.out'))).toBe('BAD_VALUE');
    expect(canonicalOutput('line 1\nline 2\n', s).text).toBe('line 1\nline 2');
  });

  it('points at the bad JSON with line and column', () => {
    const broken = '[\n  {"a": 1},\n  {"a": 2}\n  {"a": 3}\n]';
    const err = errorOf(() =>
      canonicalInput(
        broken,
        { inputs: [{ name: 'rows', type: 'jsonType' }], output: 'int' },
        '07.in',
      ),
    );
    expect(err.errorCode).toBe('INVALID_JSON');
    expect(err.details).toMatchObject({
      fileName: '07.in',
      line: 4,
      column: 3,
      parameter: 'rows',
    });
    expect(err.message).toContain("expected ',' or ']'");
  });

  it('reports an unclosed JSON value', () => {
    const err = errorOf(() => canonicalInput('{"a": [1, 2', one('object')));
    expect(err.errorCode).toBe('INVALID_JSON');
    expect(err.details).toMatchObject({ line: 1 });
  });

  it('counts values', () => {
    const s: Signature = {
      inputs: [
        { name: 'a', type: 'int' },
        { name: 'b', type: 'int' },
      ],
      output: 'int',
    };
    expect(errorOf(() => canonicalInput('1\n', s)).details).toMatchObject({
      expected: 2,
      found: 1,
    });
    expect(errorOf(() => canonicalInput('1\n2\n3\n', s)).details).toMatchObject(
      { expected: 2, found: 'more' },
    );
    expect(
      codeOf(() => canonicalInput('', { inputs: [], output: 'int' })),
    ).toBe('no error');
  });

  it('checks number and boolean values with the line', () => {
    const err = errorOf(() =>
      canonicalInput(
        '\n\n4.5\n',
        { inputs: [{ name: 'n', type: 'int' }], output: 'int' },
        '03.in',
      ),
    );
    expect(err.errorCode).toBe('BAD_VALUE');
    expect(err.details).toMatchObject({
      parameter: 'n',
      line: 3,
      expectedType: 'int',
    });
    expect(codeOf(() => canonicalInput('yes', one('bool')))).toBe('BAD_VALUE');
    expect(codeOf(() => canonicalInput('0x10', one('double')))).toBe(
      'BAD_VALUE',
    );
  });

  it('wants a one-line value on its own line after a JSON value', () => {
    const s: Signature = {
      inputs: [
        { name: 'xs', type: 'arrayOfnum' },
        { name: 'k', type: 'int' },
      ],
      output: 'int',
    };
    expect(codeOf(() => canonicalInput('[1, 2] 3', s))).toBe('BAD_VALUE');
    expect(canonicalInput('[1, 2]\n3', s).text).toBe('[1,2]\n3');
  });

  it('handles brackets and escaped quotes inside strings', () => {
    const text = '{\n  "s": "a ] } \\" [ {",\n  "t": "x"\n}';
    expect(canonicalInput(text, one('object')).text).toBe(
      JSON.stringify({ s: 'a ] } " [ {', t: 'x' }),
    );
  });

  it('is fast enough for a big pretty-printed file', () => {
    const big = JSON.stringify(
      Array.from({ length: 60000 }, (_, i) => ({ id: i, v: i % 7 })),
      null,
      2,
    );
    const started = Date.now();
    const result = canonicalInput(big, one('arrayOfObj'));
    expect(result.text.length).toBeLessThan(big.length);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('canonicalOutput', () => {
  it('compacts JSON output like the judge', () => {
    const text = '[\n  "prem",\n  "a\\"b"\n]\n\n';
    expect(canonicalOutput(text, sig).text).toBe(
      inlineCase(inlineTest, 71).expected,
    );
  });

  it('checks the output type', () => {
    expect(
      canonicalOutput('42  \n\n', { inputs: [], output: 'int' }).text,
    ).toBe('42');
    expect(
      canonicalOutput(' TRUE\n', { inputs: [], output: 'bool' }).text,
    ).toBe('true');
    expect(canonicalOutput('x\n', { inputs: [], output: 'char' }).text).toBe(
      'x',
    );
    const err = errorOf(() =>
      canonicalOutput('4.5\n', { inputs: [], output: 'int' }, '02.out'),
    );
    expect(err.errorCode).toBe('BAD_VALUE');
    expect(err.details).toEqual({
      fileName: '02.out',
      parameter: 'the output',
      expectedType: 'int',
      line: 1,
    });
    expect(
      codeOf(() => canonicalOutput('1\n2\n', { inputs: [], output: 'int' })),
    ).toBe('BAD_VALUE');
    expect(
      codeOf(() =>
        canonicalOutput('["a", 1]', { inputs: [], output: 'arrayOfStr' }),
      ),
    ).toBe('BAD_VALUE');
  });

  it('keeps any text for a string output, without trailing whitespace', () => {
    expect(
      canonicalOutput('a b\n c\n', { inputs: [], output: 'str' }).text,
    ).toBe('a b\n c');
  });

  it('refuses empty JSON output and text after the value', () => {
    expect(codeOf(() => canonicalOutput('  \n', sig))).toBe('INVALID_JSON');
    expect(
      errorOf(() => canonicalOutput('["a"]\n["b"]', sig)).details,
    ).toMatchObject({ line: 2, column: 1 });
  });

  it('records decimals in a numeric array output', () => {
    expect(
      canonicalOutput('[1, 2.5]', { inputs: [], output: 'arrayOfnum' })
        .numericHints,
    ).toEqual({ $return: 'double' });
  });
});

describe('Java format', () => {
  it('matches what the judge builds for Java inline tests', () => {
    const java = inlineCase(inlineTest, 96);
    expect(javaInput(canonicalInput(prettyIn, sig).text, sig)).toBe(java.stdin);
    expect(
      javaOutput(canonicalOutput('["prem", "a\\"b"]', sig).text, sig),
    ).toBe(java.expected);
  });

  // The Java starter code knows an object by its braces (parseJavaStrictFormat);
  // without them an object reached the student's function as plain text.
  it('keeps the braces of objects, at the top and inside arrays and objects', () => {
    const object: Signature = {
      inputs: [{ name: 'input1', type: 'jsonType' }],
      output: 'jsonType',
    };
    expect(javaInput('{"nums":[1,1,2],"k":2}', object)).toBe(
      '{"nums":[1,1,2],"k":2}',
    );
    expect(javaOutput('[{"id":1,"tag":"a"},{"id":2,"tag":"b"}]', object)).toBe(
      '[{"id":1,"tag":a},{"id":2,"tag":b}]',
    );
    expect(
      inlineCase(
        {
          inputs: [
            {
              parameterName: 'm',
              parameterType: 'map',
              parameterValue: { a: { b: 1 } },
            },
          ],
          expectedOutput: { parameterType: 'object', parameterValue: {} },
        },
        96,
      ),
    ).toEqual({ stdin: '{"a":{"b":1}}', expected: '{}' });
  });

  it('gives the Java starter code a parser that reads the values inside an object', async () => {
    const [, templates] = await generateTemplates(
      'f',
      [{ parameterName: 'input1', parameterType: 'jsonType' }],
      'int',
    );
    const java = Buffer.from(templates.java.template, 'base64').toString();
    // An array or object inside an object is parsed, not left as text.
    expect(java).toContain('map.put(key, parseJavaStrictFormat(value));');
  });
});

describe('inlineCase', () => {
  it('builds stdin and expected output as before', () => {
    expect(inlineCase(inlineTest, 71)).toEqual({
      stdin: `${JSON.stringify(students)}\n45\ntop  students \n[1,2,3]`,
      expected: '["prem","a\\"b"]',
    });
  });

  it('now also handles long, char and map values', () => {
    const test = {
      inputs: [
        {
          parameterName: 'n',
          parameterType: 'long',
          parameterValue: 9007199254740991,
        },
        { parameterName: 'c', parameterType: 'char', parameterValue: 'z' },
        { parameterName: 'm', parameterType: 'map', parameterValue: { a: 1 } },
      ],
      expectedOutput: { parameterType: 'arrayOfChar', parameterValue: ['a'] },
    };
    expect(inlineCase(test, 71)).toEqual({
      stdin: '9007199254740991\nz\n{"a":1}',
      expected: '["a"]',
    });
  });

  it('still refuses unknown types', () => {
    expect(() =>
      inlineCase(
        {
          inputs: [{ parameterType: 'graph', parameterValue: 1 }],
          expectedOutput: { parameterType: 'int', parameterValue: 1 },
        },
        71,
      ),
    ).toThrow('Unsupported input type: graph');
  });
});

describe('inlineValueProblem', () => {
  const one = { parameterType: 'int', parameterValue: 1 };
  const test = (
    type: string,
    value: unknown,
    expectedOutput: unknown = one,
  ) => ({
    inputs: [
      { parameterName: 'x', parameterType: type, parameterValue: value },
    ],
    expectedOutput,
  });

  it.each([
    ['int', 5],
    ['int', '5'], // how the judge sends it is what counts
    ['long', '9007199254740993'],
    ['float', '1.5'],
    ['bool', true],
    ['bool', 'True'],
    ['str', 'hello world'],
    ['char', 'z'],
    ['arrayOfnum', [1, 2.5]],
    ['map', { a: 1 }],
    ['jsonType', null],
  ])('accepts %s %j', (type, value) => {
    expect(inlineValueProblem(test(type, value))).toBeNull();
  });

  it.each([
    ['int', 'abc', 'x should be a 32-bit integer (got "abc")'],
    ['int', 2147483648, 'x should be a 32-bit integer (got "2147483648")'],
    ['int', [1], 'x should be a 32-bit integer (got an array)'],
    ['int', null, 'x should be a 32-bit integer (it is empty)'],
    ['str', '', 'x should be a line of text (it is empty)'],
    ['str', 'a\nb', 'x should be a line of text (it has more than one line)'],
    ['char', 'ab', 'x should be a single character (got "ab")'],
    [
      'arrayOfnum',
      [1, 'two'],
      'x should be a JSON array of numbers (element 1 is the text "two")',
    ],
    ['map', undefined, 'x should be a JSON object (it is empty)'],
    ['graph', 1, 'x has the unsupported type "graph"'],
  ])('refuses %s %j', (type, value, problem) => {
    expect(inlineValueProblem(test(type, value))).toBe(problem);
  });

  it('checks the expected output, where only text may span lines', () => {
    const out = (type: string, value: unknown) =>
      inlineValueProblem(
        test('int', 1, { parameterType: type, parameterValue: value }),
      );
    expect(out('str', 'a\nb')).toBeNull();
    expect(out('int', '1\n2')).toBe(
      'the expected output should be a 32-bit integer (it has more than one line)',
    );
    expect(out('bool', 'yes')).toBe(
      'the expected output should be true or false (got "yes")',
    );
    expect(inlineValueProblem({ inputs: [] })).toBe(
      'the expected output has the unsupported type null',
    );
  });
});

describe('judgedTestCase', () => {
  // What the pages of the current frontend read from a result's test case.
  const readLikeTheFrontend = (testCases: any) => ({
    inputs: testCases.inputs.map((input: any) => input.parameterValue),
    expected: testCases.expectedOutput.parameterValue,
    expectedType: testCases.expectedOutput.parameterType,
  });

  it('stands in for a deleted test case with what the result was judged with', () => {
    const standIn = judgedTestCase({ stdIn: '5\n7', expectedOutput: '12' });
    expect(standIn.id).toBeNull();
    expect(readLikeTheFrontend(standIn)).toEqual({
      inputs: ['5\n7'],
      expected: '12',
      expectedType: 'str',
    });
  });

  it('is still readable for a result stored before inputs were kept', () => {
    for (const old of [{}, { stdIn: null, expectedOutput: null }]) {
      expect(readLikeTheFrontend(judgedTestCase(old))).toEqual({
        inputs: [],
        expected: '',
        expectedType: 'str',
      });
    }
  });
});

describe('findJsonError', () => {
  it.each([
    ['{"a" 1}', "expected ':'"],
    ['[1,]', 'unexpected character'],
    ['{"a": tru}', 'unexpected character'],
    ['"a\nb"', 'raw control character'],
    ['[01]', "expected ',' or ']'"],
    ['{"a": 1} x', 'unexpected text after the value'],
  ])('explains %p', (text, reason) => {
    expect(findJsonError(text, 0, text.length).reason).toContain(reason);
  });

  it('finds nothing wrong in valid JSON', () => {
    const text = JSON.stringify({ a: [1, -2.5e3, true, null, 'x\\"y'], b: {} });
    expect(findJsonError(text, 0, text.length)).toBeNull();
  });
});

describe('pairFiles', () => {
  const meta = (bytes = 10, numericHints = {}) => ({
    sha256: sha256Hex(String(Math.random())),
    bytes,
    preview: 'p',
    numericHints,
  });
  const limits = {
    maxTests: 3,
    maxInBytes: 100,
    maxOutBytes: 50,
    maxTotalBytes: 500,
  };

  it('pairs and orders tests naturally, merging hints', () => {
    const files = {
      '10.in': meta(),
      '10.out': meta(5),
      '2.in': meta(20, { xs: 'double' }),
      '2.out': meta(5, { $return: 'double' }),
    };
    const { tests, totalBytes, numericHints } = pairFiles(files, limits, 2);
    expect(tests.map((t) => t.name)).toEqual(['2', '10']);
    expect(totalBytes).toBe(40);
    expect(numericHints).toEqual({ xs: 'double', $return: 'double' });
    expect(tests[0].in).toEqual({
      sha256: files['2.in'].sha256,
      bytes: 20,
      preview: 'p',
    });
  });

  it('checks the declared number of tests', () => {
    const files = { '1.in': meta(), '1.out': meta() };
    const err = errorOf(() => pairFiles(files, limits, 3));
    expect(err.errorCode).toBe('TEST_COUNT_MISMATCH');
    expect(err.details).toEqual({ expected: 3, found: 1 });
  });

  it('refuses an incomplete or oversized set', () => {
    expect(
      errorOf(() => pairFiles({ '1.in': meta(), '2.out': meta() }, limits))
        .details,
    ).toEqual({ missing: ['1.out', '2.in'] });
    expect(
      codeOf(() =>
        pairFiles(
          { 'a.in': meta(), 'a.out': meta(), 'A.in': meta(), 'A.out': meta() },
          limits,
        ),
      ),
    ).toBe('DUPLICATE_NAME');
    expect(codeOf(() => pairFiles({}, limits))).toBe('NO_TESTS');
    const four = Object.fromEntries(
      ['1', '2', '3', '4'].flatMap((n) => [
        [`${n}.in`, meta()],
        [`${n}.out`, meta()],
      ]),
    );
    expect(codeOf(() => pairFiles(four, limits))).toBe('TOO_MANY_TESTS');
    expect(
      codeOf(() => pairFiles({ '1.in': meta(101), '1.out': meta() }, limits)),
    ).toBe('IN_TOO_LARGE');
    const big = {
      '1.in': meta(100),
      '1.out': meta(50),
      '2.in': meta(100),
      '2.out': meta(50),
      '3.in': meta(100),
      '3.out': meta(50),
    };
    expect(
      codeOf(() => pairFiles(big, { ...limits, maxTotalBytes: 400 })),
    ).toBe('TOTAL_TOO_LARGE');
  });

  it('merges numeric hints', () => {
    expect(mergeNumericHints([{ a: 'double' }, null, { b: 'double' }])).toEqual(
      { a: 'double', b: 'double' },
    );
  });
});

describe('hintSamples', () => {
  it('makes the C++ starter code use double where uploaded tests have decimals', async () => {
    const params = [
      {
        parameterName: 'xs',
        parameterType: 'arrayOfnum',
        parameterValue: [1, 2],
      },
    ];
    const inline = [
      {
        inputs: params,
        expectedOutput: { parameterType: 'arrayOfnum', parameterValue: [3] },
      },
    ];
    const [, plain] = await generateCppTemplate('f', params, 'arrayOfnum', {
      allTestCases: inline,
    });
    const [, hinted] = await generateCppTemplate('f', params, 'arrayOfnum', {
      allTestCases: [
        ...inline,
        ...hintSamples({ xs: 'double', $return: 'double' }),
      ],
    });
    expect(plain).toContain('vector<long long> xs;');
    expect(hinted).toContain('vector<double> xs;');
  });
});
