import {
  base64Length,
  Judge0Error,
  Judge0Http,
  JudgeCase,
  packBatches,
  RunOptions,
  runOnJudge0,
  truncateText,
} from './judge0';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');

const options: RunOptions = {
  maxBatchSize: 20,
  maxBatchBytes: 8 * 1024 * 1024,
  parallelBatches: 2,
  pollIntervalMs: 0,
  pollAttempts: 5,
  sleep: async () => undefined,
};

/**
 * A fake Judge0: a submission is Accepted when its program "prints" the
 * expected output; the program is the source code, which can say
 * "wrong:<n>" (wrong answer for the n-th created submission), "compile" or "slow".
 */
function fakeJudge0() {
  const subs = new Map<string, any>();
  const calls = { creates: [] as any[][], polls: 0, outputs: [] as string[][] };
  let counter = 0;
  const http: Judge0Http = {
    async createBatch(submissions) {
      calls.creates.push(submissions);
      return submissions.map((s: any) => {
        const token = `t${++counter}`;
        const source = String(s.source_code);
        let status = { id: 3, description: 'Accepted' };
        if (source === 'compile')
          status = { id: 6, description: 'Compilation Error' };
        else if (
          source.startsWith('wrong:') &&
          source.slice(6).split(',').includes(String(counter))
        ) {
          status = { id: 4, description: 'Wrong Answer' };
        }
        subs.set(token, { token, status, s, pendingPolls: 1 });
        return { token };
      });
    },
    async getBatch(tokens, fields) {
      if (fields.includes('stdout')) {
        calls.outputs.push(tokens);
        return tokens.map((token) => {
          const { status } = subs.get(token);
          return {
            token,
            stdout: status.id === 4 ? b64('wrong output\n') : null,
            stderr: null,
            compile_output:
              status.id === 6 ? b64('main.c:1: error: expected ;') : null,
          };
        });
      }
      calls.polls++;
      // Answer in reverse order: results must be matched by token.
      return [...tokens].reverse().map((token) => {
        const entry = subs.get(token);
        if (
          String(entry.s.source_code) === 'slow' ||
          entry.pendingPolls-- > 0
        ) {
          return {
            token,
            status_id: 2,
            status: { id: 2, description: 'Processing' },
            time: null,
            memory: null,
          };
        }
        return {
          token,
          status_id: entry.status.id,
          status: entry.status,
          time: '0.01',
          memory: 1024,
        };
      });
    },
  };
  return { http, calls, subs };
}

const cases = (n: number, hiddenFrom = n): JudgeCase[] =>
  Array.from({ length: n }, (_, i) => ({
    stdin: `in ${i}`,
    expected: `out ${i}`,
    hidden: i >= hiddenFrom,
  }));

describe('packBatches', () => {
  it('splits by count and by bytes; an oversized item goes alone', () => {
    const sizes = [5, 5, 5, 5, 5];
    expect(packBatches(sizes, (x) => x, 2, 100).map((b) => b.length)).toEqual([
      2, 2, 1,
    ]);
    expect(packBatches([6, 6, 6, 20, 1], (x) => x, 20, 12)).toEqual([
      [6, 6],
      [6],
      [20],
      [1],
    ]);
    expect(packBatches([], (x: number) => x, 20, 10)).toEqual([]);
  });

  it('computes base64 sizes', () => {
    expect(base64Length(3)).toBe(4);
    expect(base64Length(4)).toBe(8);
    expect(base64Length(6 * 1024 * 1024)).toBe(8 * 1024 * 1024);
  });
});

describe('truncateText', () => {
  it('cuts long text and says how long it was', () => {
    expect(truncateText('abc', 5)).toBe('abc');
    expect(truncateText(null)).toBeNull();
    expect(truncateText('abcdefgh', 3)).toBe(
      'abc\n… (truncated; 8 bytes in total)',
    );
  });
});

describe('runOnJudge0', () => {
  it('sends batches of at most 20, base64-encoded, and keeps result order', async () => {
    const { http, calls } = fakeJudge0();
    const results = await runOnJudge0(http, 'src', 71, cases(45), options);
    expect(calls.creates.map((b) => b.length)).toEqual([20, 20, 5]);
    const first = calls.creates[0][0];
    expect(first).toMatchObject({ language_id: 71, source_code: 'src' });
    expect(unb64(first.stdin)).toBe('in 0');
    expect(unb64(first.expected_output)).toBe('out 0');
    expect(results).toHaveLength(45);
    expect(
      results.every((r) => r.status === 'Accepted' && r.time === '0.01'),
    ).toBe(true);
    expect(results.map((r) => r.token)).toEqual(
      Array.from({ length: 45 }, (_, i) => `t${i + 1}`),
    );
    // Nothing failed, so no output was fetched; accepted visible tests show the expected output.
    expect(calls.outputs).toEqual([]);
    expect(results[3].stdout).toBe('out 3');
  });

  it('packs by request size too', async () => {
    const { http, calls } = fakeJudge0();
    const big = 'x'.repeat(3 * 1024 * 1024); // 4 MB in base64
    const bigCases = [0, 1, 2].map(() => ({
      stdin: big,
      expected: '1',
      hidden: true,
    }));
    await runOnJudge0(http, 'src', 71, bigCases, options);
    expect(calls.creates.map((b) => b.length)).toEqual([1, 1, 1]);
  });

  it('fetches output only for failed visible tests and never returns hidden data', async () => {
    const { http, calls } = fakeJudge0();
    // Submissions 2 (visible) and 5 (hidden) are wrong.
    const results = await runOnJudge0(
      http,
      'wrong:2,5',
      71,
      cases(6, 3),
      options,
    );
    expect(results.map((r) => r.status)).toEqual([
      'Accepted',
      'Wrong Answer',
      'Accepted',
      'Accepted',
      'Wrong Answer',
      'Accepted',
    ]);
    expect(calls.outputs).toEqual([['t2']]);
    expect(results[1].stdout).toBe('wrong output\n');
    expect(results[4].stdout).toBeNull();
    expect(results[4].stderr).toBeNull();
    expect(results[4].compileOutput).toBeNull();
  });

  it('stops sending batches after a compilation error', async () => {
    const { http, calls } = fakeJudge0();
    const results = await runOnJudge0(http, 'compile', 71, cases(65, 2), {
      ...options,
      parallelBatches: 1,
    });
    expect(calls.creates).toHaveLength(1);
    expect(results.every((r) => r.status === 'Compilation Error')).toBe(true);
    expect(results[0].compileOutput).toBe('main.c:1: error: expected ;');
    expect(results[64].token).toBeNull();
    expect(results[64].compileOutput).toBe('main.c:1: error: expected ;');
  });

  it('gives the compile output even when only hidden tests ran', async () => {
    const { http } = fakeJudge0();
    const results = await runOnJudge0(
      http,
      'compile',
      71,
      cases(2, 0),
      options,
    );
    expect(results[1].compileOutput).toBe('main.c:1: error: expected ;');
    expect(results[1].stdout).toBeNull();
  });

  it('raises the output limit for big expected outputs', async () => {
    const { http, calls } = fakeJudge0();
    await runOnJudge0(
      http,
      'src',
      71,
      [{ stdin: '', expected: 'y'.repeat(2 * 1024 * 1024), hidden: true }],
      options,
    );
    expect(calls.creates[0][0].max_file_size).toBe(2624);
  });

  // Measured on the hosted judge: Java needs about 258 MB to read a 5 MB test,
  // and Judge0's own limit of 256 MB killed it ("Runtime Error (NZEC)").
  it('gives every run 512 MB of memory', async () => {
    const { http, calls } = fakeJudge0();
    await runOnJudge0(http, 'src', 96, cases(2), options);
    expect(calls.creates[0].map((s: any) => s.memory_limit)).toEqual([
      512000, 512000,
    ]);
  });

  it('times out with the usual message', async () => {
    const { http } = fakeJudge0();
    await expect(
      runOnJudge0(http, 'slow', 71, cases(1), options),
    ).rejects.toThrow(
      new Judge0Error('Code execution timed out. Please try again.'),
    );
  });

  it('fails clearly when Judge0 returns no tokens', async () => {
    const http: Judge0Http = {
      createBatch: async () => [{}] as any,
      getBatch: async () => [],
    };
    await expect(
      runOnJudge0(http, 'src', 71, cases(1), options),
    ).rejects.toThrow('Failed to create code execution submissions');
  });
});
