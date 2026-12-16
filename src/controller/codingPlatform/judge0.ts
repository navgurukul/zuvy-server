// Running code against tests on Judge0 (docs/test-case-upload.md, "Judging").
//
// - Tests are packed into batches of at most `maxBatchSize` submissions
//   (Judge0's limit, 20 by default) and `maxBatchBytes` of request JSON
//   (stdin and expected output are base64, +33%; the hosted API rejects
//   requests around 10 MB).
// - Polling asks only for status, time and memory.
// - Once a batch comes back with a compilation error, no more batches are
//   sent: every test would fail the same way (saves the daily quota).
// - Output (stdout, stderr, compile output) is fetched only for visible tests
//   that did not pass, base64-encoded (so invalid UTF-8 can't break a poll).
//   Hidden (uploaded) tests never return their data.

import axios from 'axios';

export const STATUS_ACCEPTED = 3;
export const STATUS_COMPILATION_ERROR = 6;
export const OUTPUT_LIMIT = 8 * 1024;
// In KB. Judge0's own limit is 256 MB; Java needs about 258 MB to read a 5 MB test.
export const MEMORY_LIMIT_KB = 512000;

export interface JudgeCase {
  stdin: string;
  expected: string;
  hidden: boolean;
}

export interface JudgeResult {
  token: string | null;
  statusId: number;
  status: string;
  time: string | null;
  memory: number | null;
  stdout?: string | null;
  stderr?: string | null;
  compileOutput?: string | null;
}

export interface Judge0Http {
  createBatch(submissions: object[]): Promise<{ token?: string }[]>;
  getBatch(tokens: string[], fields: string): Promise<any[]>;
}

export interface RunOptions {
  maxBatchSize: number;
  maxBatchBytes: number;
  parallelBatches: number;
  pollIntervalMs: number;
  /** Polls per batch before giving up (each after pollIntervalMs). */
  pollAttempts: number;
  sleep?: (ms: number) => Promise<void>;
}

export class Judge0Error extends Error {}

export const base64Length = (bytes: number) => 4 * Math.ceil(bytes / 3);
const toBase64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const fromBase64 = (text: string | null | undefined) =>
  text === null || text === undefined
    ? null
    : Buffer.from(text, 'base64').toString('utf8');

/** Cuts long text for responses and storage, saying how long it was. */
export function truncateText(
  text: string | null | undefined,
  limit = OUTPUT_LIMIT,
): string | null {
  if (text === null || text === undefined) return null;
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n… (truncated; ${Buffer.byteLength(text)} bytes in total)`;
}

/** Splits items into consecutive groups of at most maxCount items and maxBytes (one oversized item goes alone). */
export function packBatches<T>(
  items: T[],
  sizeOf: (item: T) => number,
  maxCount: number,
  maxBytes: number,
): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = sizeOf(item);
    if (
      current.length &&
      (current.length >= maxCount || bytes + size > maxBytes)
    ) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(item);
    bytes += size;
  }
  if (current.length) batches.push(current);
  return batches;
}

function byToken(list: any[], tokens: string[]): any[] {
  const map = new Map((list ?? []).filter(Boolean).map((s) => [s.token, s]));
  return tokens.map((token) => map.get(token));
}

async function pollUntilDone(
  http: Judge0Http,
  tokens: string[],
  options: RunOptions,
): Promise<any[]> {
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= options.pollAttempts; attempt++) {
    const statuses = byToken(
      await http.getBatch(tokens, 'token,status_id,status,time,memory'),
      tokens,
    );
    if (statuses.every((s) => s && s.status_id >= STATUS_ACCEPTED))
      return statuses;
    if (attempt < options.pollAttempts) await sleep(options.pollIntervalMs);
  }
  throw new Judge0Error('Code execution timed out. Please try again.');
}

/** Runs the code on every case; results in the same order as `cases`. */
export async function runOnJudge0(
  http: Judge0Http,
  sourceCode: string,
  languageId: number,
  cases: JudgeCase[],
  options: RunOptions,
): Promise<JudgeResult[]> {
  const sourceBytes = Buffer.byteLength(sourceCode ?? '');
  const indexed = cases.map((judgeCase, index) => {
    const expectedBytes = Buffer.byteLength(judgeCase.expected);
    return {
      judgeCase,
      index,
      expectedBytes,
      size:
        base64Length(Buffer.byteLength(judgeCase.stdin)) +
        base64Length(expectedBytes) +
        sourceBytes +
        200,
    };
  });
  const batches = packBatches(
    indexed,
    (x) => x.size,
    options.maxBatchSize,
    options.maxBatchBytes,
  );
  const results: JudgeResult[] = new Array(cases.length);
  let compileFailed = false;
  let next = 0;

  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      if (compileFailed) {
        for (const { index } of batch) {
          results[index] = {
            token: null,
            statusId: STATUS_COMPILATION_ERROR,
            status: 'Compilation Error',
            time: null,
            memory: null,
          };
        }
        continue;
      }
      const submissions = batch.map(({ judgeCase, expectedBytes }) => {
        const submission: Record<string, unknown> = {
          language_id: languageId,
          source_code: sourceCode,
          stdin: toBase64(judgeCase.stdin),
          expected_output: toBase64(judgeCase.expected),
          memory_limit: MEMORY_LIMIT_KB,
        };
        // Judge0 limits the files a program writes (stdout too) to 1 MB unless told otherwise.
        if (expectedBytes > 900 * 1024) {
          submission.max_file_size = Math.min(
            4096,
            Math.ceil((expectedBytes * 1.25) / 1024) + 64,
          );
        }
        return submission;
      });
      const created = await http.createBatch(submissions);
      const tokens = Array.isArray(created) ? created.map((c) => c?.token) : [];
      if (tokens.length !== batch.length || tokens.some((t) => !t)) {
        throw new Judge0Error('Failed to create code execution submissions');
      }
      const statuses = await pollUntilDone(http, tokens, options);
      statuses.forEach((s, i) => {
        results[batch[i].index] = {
          token: s.token,
          statusId: s.status_id,
          status: s.status?.description ?? String(s.status_id),
          time: s.time ?? null,
          memory: s.memory ?? null,
        };
        if (s.status_id === STATUS_COMPILATION_ERROR) compileFailed = true;
      });
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(options.parallelBatches, batches.length) },
      worker,
    ),
  );

  // Outputs: failed visible tests, plus one compile error if only hidden tests had it.
  const wanted = results
    .map((r, i) => ({ r, i }))
    .filter(
      ({ r, i }) =>
        r.token && r.statusId !== STATUS_ACCEPTED && !cases[i].hidden,
    );
  const firstCompile = results.findIndex(
    (r) => r.token && r.statusId === STATUS_COMPILATION_ERROR,
  );
  if (
    firstCompile >= 0 &&
    !wanted.some(({ r }) => r.statusId === STATUS_COMPILATION_ERROR)
  ) {
    wanted.push({ r: results[firstCompile], i: firstCompile });
  }
  let compileOutput: string | null = null;
  for (const group of packBatches(
    wanted,
    () => 1,
    options.maxBatchSize,
    Infinity,
  )) {
    const tokens = group.map(({ r }) => r.token);
    const outputs = byToken(
      await http.getBatch(tokens, 'token,stdout,stderr,compile_output'),
      tokens,
    );
    group.forEach(({ r }, k) => {
      const out = outputs[k] ?? {};
      r.compileOutput = truncateText(fromBase64(out.compile_output));
      if (r.compileOutput && compileOutput === null)
        compileOutput = r.compileOutput;
      if (!cases[group[k].i].hidden) {
        r.stdout = truncateText(fromBase64(out.stdout));
        r.stderr = truncateText(fromBase64(out.stderr));
      }
    });
  }
  results.forEach((r, i) => {
    if (r.statusId === STATUS_COMPILATION_ERROR && !r.compileOutput)
      r.compileOutput = compileOutput;
    if (cases[i].hidden) {
      r.stdout = null;
      r.stderr = null;
      if (r.statusId !== STATUS_COMPILATION_ERROR) r.compileOutput = null;
    } else if (r.statusId === STATUS_ACCEPTED) {
      // Accepted means the output matched the expected output (Judge0 ignores trailing whitespace).
      r.stdout = truncateText(cases[i].expected);
      r.stderr = null;
      r.compileOutput = null;
    }
  });
  return results;
}

/** Judge0 on RapidAPI (RAPID_BASE_URL, RAPID_API_KEY, RAPID_HOST), read when called. */
export function rapidApiJudge0(): Judge0Http & { configInfo(): Promise<any> } {
  const settings = () => {
    const { RAPID_BASE_URL, RAPID_API_KEY, RAPID_HOST } = process.env;
    return {
      base: RAPID_BASE_URL,
      headers: {
        'X-RapidAPI-Key': RAPID_API_KEY,
        'X-RapidAPI-Host': RAPID_HOST,
      },
    };
  };
  return {
    async createBatch(submissions) {
      const { base, headers } = settings();
      const response = await axios.post(
        `${base}/submissions/batch?base64_encoded=true`,
        { submissions },
        {
          headers: { ...headers, 'content-type': 'application/json' },
          maxBodyLength: Infinity,
          maxContentLength: Infinity,
        },
      );
      return response.data;
    },
    async getBatch(tokens, fields) {
      const { base, headers } = settings();
      const response = await axios.get(`${base}/submissions/batch`, {
        params: { tokens: tokens.join(','), base64_encoded: true, fields },
        headers,
        maxContentLength: Infinity,
      });
      return response.data?.submissions ?? response.data;
    },
    async configInfo() {
      const { base, headers } = settings();
      const response = await axios.get(`${base}/config_info`, {
        headers,
        timeout: 5000,
      });
      return response.data;
    },
  };
}
