// The submission history and the judge wait of CodingPlatformService. The
// database is mocked: no query leaves this file.
const mockFindMany = jest.fn();
jest.mock('../../db/index', () => ({
  db: {
    query: {
      zuvyPracticeCode: { findMany: (...args) => mockFindMany(...args) },
    },
  },
}));

import { CodingPlatformService } from './codingPlatform.service';

const service = () => new CodingPlatformService({} as any);

// What the frontend's submission pages do with a result row, without checks.
const readLikeFrontend = (row: any) => ({
  inputs: row.testCases.inputs.map((input: any) => input.parameterValue),
  expected: row.testCases.expectedOutput.parameterValue,
  type: row.testCases.expectedOutput.parameterType,
});

describe('getPracticeCode', () => {
  const squareOf5 = {
    id: 10,
    inputs: [{ parameterName: 'n', parameterType: 'int', parameterValue: 5 }],
    expectedOutput: { parameterType: 'int', parameterValue: 25 },
  };
  const result = (fields: object) => ({
    testcastId: null,
    testSetId: null,
    testName: null,
    status: 'Accepted',
    languageId: 71,
    stdIn: null,
    expectedOutput: null,
    testCases: null,
    ...fields,
  });

  beforeEach(() => {
    mockFindMany.mockReset();
    mockFindMany.mockResolvedValue([
      {
        id: 5,
        status: 'Accepted',
        action: 'submit',
        questionId: 1,
        programLangId: '71',
        sourceCode: 'print(1)',
        questionDetail: { id: 1 },
        TestCasesSubmission: [
          result({
            id: 1,
            testcastId: 10,
            stdIn: '5\n',
            expectedOutput: '25\n',
            testCases: squareOf5,
          }),
          // its test case was deleted after the student submitted
          result({ id: 2, stdIn: '6\n', expectedOutput: '36\n' }),
          // the same, stored before results kept their input
          result({ id: 3 }),
          // an uploaded (hidden) test
          result({ id: 4, testSetId: 9, testName: '01' }),
        ],
      },
    ]);
  });

  const history = async () => {
    const [error, response] = await service().getPracticeCode(
      1,
      99,
      NaN,
      undefined,
      undefined,
    );
    expect(error).toBeNull();
    return response.data.TestCasesSubmission;
  };

  it('leaves a result alone while its test case exists', async () => {
    const rows = await history();
    expect(rows[0].testCases).toEqual(squareOf5);
    expect(rows[0]).not.toHaveProperty('hidden');
    expect(rows[0]).not.toHaveProperty('languageId');
  });

  it('gives a result whose test case was deleted a stand-in built from what it was judged with, never null', async () => {
    const rows = await history();
    expect(rows[1].testCases).toEqual({
      id: null,
      inputs: [
        { parameterName: 'input', parameterType: 'str', parameterValue: '6\n' },
      ],
      expectedOutput: { parameterType: 'str', parameterValue: '36\n' },
    });
    expect(rows[2].testCases).toEqual({
      id: null,
      inputs: [],
      expectedOutput: { parameterType: 'str', parameterValue: '' },
    });
    expect(rows[1]).not.toHaveProperty('hidden');
    expect(rows.slice(0, 3).map(readLikeFrontend)).toEqual([
      { inputs: [5], expected: 25, type: 'int' },
      { inputs: ['6\n'], expected: '36\n', type: 'str' },
      { inputs: [], expected: '', type: 'str' },
    ]);
  });

  it('keeps the result of an uploaded test as it was: hidden, with no test case', async () => {
    const rows = await history();
    expect(rows[3]).toMatchObject({
      testcastId: null,
      testCases: null,
      testSetId: 9,
      testName: '01',
      hidden: true,
    });
  });

  it('asks for the results in the order they were judged (by id)', async () => {
    await history();
    expect(orderOf(mockFindMany.mock.calls[0][0])).toEqual(['asc', 'the id']);
  });
});

// The order a query asks its results in, e.g. ['asc', 'the id'].
const orderOf = (query: any) =>
  query.with.TestCasesSubmission.orderBy(
    { id: 'the id' },
    { asc: (column: unknown) => ['asc', column] },
  );

describe('getTestcasesSubmissionBySubmissionId', () => {
  it('asks for the results in the order they were judged (by id)', async () => {
    mockFindMany.mockReset();
    mockFindMany.mockResolvedValue([{ id: 5, TestCasesSubmission: [] }]);
    const [error] = await service().getTestcasesSubmissionBySubmissionId(5);
    expect(error).toBeNull();
    expect(orderOf(mockFindMany.mock.calls[0][0])).toEqual(['asc', 'the id']);
  });
});

describe('how long Run and Submit wait for the judge', () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  const pollAttempts = async (waitSeconds?: string) => {
    process.env.JUDGE0_MAX_BATCH_SIZE = '20'; // so the judge isn't asked for it
    if (waitSeconds === undefined) delete process.env.JUDGE0_MAX_WAIT_SECONDS;
    else process.env.JUDGE0_MAX_WAIT_SECONDS = waitSeconds;
    const options = await (service() as any).judgeOptions();
    expect(options.pollIntervalMs).toBe(500);
    return options.pollAttempts;
  };

  it('is a minute per batch by default (two polls a second)', async () => {
    expect(await pollAttempts()).toBe(120);
  });

  it('follows JUDGE0_MAX_WAIT_SECONDS', async () => {
    expect(await pollAttempts('90')).toBe(180);
    expect(await pollAttempts('0.4')).toBe(1); // never zero polls
  });

  it('falls back to the default for a value that is not a positive number', async () => {
    expect(await pollAttempts('abc')).toBe(120);
    expect(await pollAttempts('')).toBe(120);
    expect(await pollAttempts('0')).toBe(120);
    expect(await pollAttempts('-5')).toBe(120);
  });
});
