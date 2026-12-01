// Uploaded test cases of coding questions: upload sessions (the admin declares
// the parameter types, output type and number of tests), per-file checking
// and cleaning, commit into immutable versions, and reading a version at
// judge time through a memory cache (docs/test-case-upload.md).

import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ByteLruCache } from './test-files.cache';
import {
  publicLimits,
  testFilesConfig,
  TestFilesConfig,
} from './test-files.config';
import { TestFileError, TestFileErrorCode } from './test-files.errors';
import {
  canonicalInput,
  canonicalOutput,
  decodeText,
  FileMeta,
  JAVA_LANGUAGE_ID,
  javaInput,
  javaOutput,
  NumericHints,
  pairFiles,
  parseFileName,
  preview,
  sameSignature,
  sha256Hex,
  Signature,
  signatureOf,
  validateSignature,
} from './test-files.format';
import {
  QuestionRow,
  TestFilesRepository,
  TestSetRow,
  UploadRow,
} from './test-files.repository';
import { TestFileStore } from './test-files.store';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_CACHED_SETS = 500;

export interface JudgeFileCase {
  name: string;
  stdin: string;
  expected: string;
}

/** What the admin declares when starting an upload. */
export interface SessionRequest {
  inputs: { name: string; type: string }[];
  output: string;
  testCount: number;
  startFrom?: 'active' | 'empty';
  baseVersion?: number | null;
}

/** Runs `worker` over `items`, at most `limit` at a time, keeping order. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await worker(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
  return results;
}

/** What a client sees of a session's files (numeric hints are internal). */
function publicFiles(files: Record<string, FileMeta>) {
  return Object.fromEntries(
    Object.entries(files ?? {}).map(([name, meta]) => {
      const shown = { ...meta };
      delete shown.numericHints;
      return [name, shown];
    }),
  );
}

const describeSignature = (signature: Signature) =>
  `${signature.inputs.map((i) => `${i.name}: ${i.type}`).join(', ') || 'no parameters'} -> ${signature.output}`;

@Injectable()
export class TestFilesService {
  private readonly logger = new Logger(TestFilesService.name);
  private readonly config: TestFilesConfig = testFilesConfig();
  /** Cleaned file texts by sha256 (and derived Java forms), bounded by bytes. */
  private readonly texts = new ByteLruCache<string>(
    this.config.cacheMaxBytes,
    (text) => Buffer.byteLength(text),
  );
  /** Published versions by id; they never change. */
  private readonly sets = new Map<number, TestSetRow>();

  constructor(
    private readonly repo: TestFilesRepository,
    private readonly store: TestFileStore,
  ) {}

  // ------------------------------------------------------------ helpers

  private async question(
    orgId: number,
    questionId: number,
  ): Promise<QuestionRow> {
    const question = await this.repo.findQuestion(Number(questionId));
    if (!question || Number(question.orgId) !== Number(orgId)) {
      throw new TestFileError(
        'QUESTION_NOT_FOUND',
        'Coding question not found in this organization',
      );
    }
    return question;
  }

  /**
   * A question's inline tests (if it has any) define its starter code, so a
   * declared signature must match them.
   */
  private async assertMatchesInline(
    questionId: number,
    signature: Signature,
    code: TestFileErrorCode,
  ): Promise<void> {
    const inline = signatureOf(await this.repo.firstInlineTest(questionId));
    if (inline && !sameSignature(inline, signature)) {
      throw new TestFileError(
        code,
        code === 'SIGNATURE_CHANGED'
          ? `The question's inline tests changed after this upload started; they now use ${describeSignature(inline)}. Start a new upload`
          : `The question's inline tests use ${describeSignature(inline)}; declare the same parameters, types and output type`,
        { expected: inline },
      );
    }
  }

  async testSet(id: number): Promise<TestSetRow> {
    const cached = this.sets.get(Number(id));
    if (cached) return cached;
    const set = await this.repo.findTestSet(Number(id));
    if (!set) throw new Error(`Test set ${id} not found`);
    if (this.sets.size >= MAX_CACHED_SETS)
      this.sets.delete(this.sets.keys().next().value);
    this.sets.set(set.id, set);
    return set;
  }

  private async upload(
    questionId: number,
    uploadId: string,
  ): Promise<UploadRow> {
    const upload = UUID_RE.test(uploadId ?? '')
      ? await this.repo.findUpload(uploadId)
      : null;
    if (!upload || Number(upload.questionId) !== Number(questionId)) {
      throw new TestFileError('UPLOAD_NOT_FOUND', 'Upload session not found');
    }
    return upload;
  }

  private isExpired(upload: UploadRow): boolean {
    return new Date(upload.expiresAt).getTime() <= Date.now();
  }

  private async openUpload(
    questionId: number,
    uploadId: string,
  ): Promise<UploadRow> {
    const upload = await this.upload(questionId, uploadId);
    if (upload.status !== 'open' || this.isExpired(upload)) {
      throw new TestFileError(
        'UPLOAD_CLOSED',
        upload.status === 'committed'
          ? 'This upload was already committed; start a new one to change the tests'
          : 'This upload has expired; start a new one',
      );
    }
    return upload;
  }

  /** A session pre-filled from a version: same files, nothing copied. */
  private filesFromSet(set: TestSetRow): Record<string, FileMeta> {
    const inputHints: NumericHints = {};
    const outputHints: NumericHints = {};
    for (const [name, kind] of Object.entries(set.numericHints ?? {})) {
      if (name === '$return') outputHints[name] = kind;
      else inputHints[name] = kind;
    }
    const files: Record<string, FileMeta> = {};
    for (const test of set.tests) {
      files[`${test.name}.in`] = {
        ...test.in,
        warnings: [],
        numericHints: inputHints,
        fromVersion: set.version,
      };
      files[`${test.name}.out`] = {
        ...test.out,
        warnings: [],
        numericHints: outputHints,
        fromVersion: set.version,
      };
    }
    return files;
  }

  // ------------------------------------------------------------ admin API

  /**
   * Starts an upload: the admin declares the parameters (names and types), the
   * output type and how many tests they will upload; files then come one at a
   * time and each is checked against these types.
   */
  async createSession(
    orgId: number,
    questionId: number,
    userId: number,
    body: SessionRequest,
  ) {
    const question = await this.question(orgId, questionId);
    const signature = validateSignature({
      inputs: body?.inputs,
      output: body?.output,
    });
    const testCount = Number(body?.testCount);
    if (
      !Number.isInteger(testCount) ||
      testCount < 1 ||
      testCount > this.config.maxTests
    ) {
      throw new TestFileError(
        'INVALID_TEST_COUNT',
        `testCount must be a whole number from 1 to ${this.config.maxTests}`,
        { limit: this.config.maxTests },
      );
    }
    await this.assertMatchesInline(
      question.id,
      signature,
      'SIGNATURE_MISMATCH',
    );

    const active = question.activeTestSetId
      ? await this.testSet(question.activeTestSetId)
      : null;
    const currentVersion = active?.version ?? null;
    if (
      body?.baseVersion !== undefined &&
      (body.baseVersion ?? null) !== currentVersion
    ) {
      throw new TestFileError(
        'VERSION_CONFLICT',
        `The tests are now at version ${currentVersion}; reload before uploading`,
        { currentVersion },
      );
    }
    const startFrom = body?.startFrom ?? (active ? 'active' : 'empty');
    let files: Record<string, FileMeta> = {};
    if (startFrom === 'active' && active) {
      if (!sameSignature(active.signature, signature)) {
        throw new TestFileError(
          'SIGNATURE_CHANGED',
          `The current tests use ${describeSignature(active.signature)}; to change the parameters, start an empty upload (startFrom: "empty")`,
          { expected: active.signature },
        );
      }
      files = this.filesFromSet(active);
    }
    const uploadId = randomUUID();
    const expiresAt = new Date(
      Date.now() + this.config.sessionTtlMs,
    ).toISOString();
    await this.repo.createUpload({
      id: uploadId,
      questionId: question.id,
      baseVersion: currentVersion,
      signature,
      testCount,
      files,
      createdBy: Number(userId),
      expiresAt,
    });
    return {
      uploadId,
      baseVersion: currentVersion,
      expiresAt,
      signature,
      testCount,
      limits: publicLimits(this.config),
      files: publicFiles(files),
    };
  }

  async uploadFile(
    orgId: number,
    questionId: number,
    uploadId: string,
    fileName: string,
    body: unknown,
    checksum?: string,
  ) {
    const { test, kind } = parseFileName(fileName);
    await this.question(orgId, questionId);
    const upload = await this.openUpload(questionId, uploadId);
    if (!Buffer.isBuffer(body)) {
      throw new TestFileError(
        'UNSUPPORTED_MEDIA_TYPE',
        'Send the file bytes with Content-Type: application/octet-stream',
      );
    }
    if (body.length > this.config.maxRawFileBytes) {
      throw new TestFileError(
        'FILE_TOO_LARGE',
        `${fileName} is larger than ${this.config.maxRawFileBytes} bytes`,
        { fileName, limit: this.config.maxRawFileBytes },
      );
    }
    // No more distinct tests than the admin declared.
    const tests = new Set(
      Object.keys(upload.files ?? {}).map((name) => parseFileName(name).test),
    );
    if (!tests.has(test) && tests.size + 1 > upload.testCount) {
      throw new TestFileError(
        'TOO_MANY_TESTS',
        `This upload was started for ${upload.testCount} test(s) and already has ${tests.size}; ${test} would be one more`,
        { limit: upload.testCount },
      );
    }
    const rawSha256 = sha256Hex(body);
    if (checksum && checksum.trim().toLowerCase() !== rawSha256) {
      throw new TestFileError(
        'CHECKSUM_MISMATCH',
        `${fileName} arrived different from what was sent (SHA-256 mismatch); upload it again`,
        { fileName },
      );
    }
    const { text, warnings } = decodeText(body, fileName);
    // Every value is checked against the declared types here.
    const canonical =
      kind === 'in'
        ? canonicalInput(text, upload.signature, fileName)
        : canonicalOutput(text, upload.signature, fileName);
    if (canonical.jsonCompacted) warnings.push('JSON_COMPACTED');

    const bytes = Buffer.byteLength(canonical.text);
    const limit =
      kind === 'in' ? this.config.maxInBytes : this.config.maxOutBytes;
    if (bytes > limit) {
      throw new TestFileError(
        kind === 'in' ? 'IN_TOO_LARGE' : 'OUT_TOO_LARGE',
        `${fileName} is ${bytes} bytes after cleaning; the limit is ${limit}` +
          (kind === 'out' ? ' (Judge0 caps program output)' : ''),
        { fileName, bytes, limit },
      );
    }
    // Early total check; the commit re-checks everything.
    const replaced = Object.prototype.hasOwnProperty.call(
      upload.files ?? {},
      fileName,
    );
    const totalBytes =
      Object.entries(upload.files ?? {})
        .filter(([name]) => name !== fileName)
        .reduce((sum, [, meta]) => sum + (Number(meta.bytes) || 0), 0) + bytes;
    if (totalBytes > this.config.maxTotalBytes) {
      throw new TestFileError(
        'TOTAL_TOO_LARGE',
        `All files together would be ${totalBytes} bytes; the limit is ${this.config.maxTotalBytes}`,
        { totalBytes, limit: this.config.maxTotalBytes },
      );
    }

    const sha256 = sha256Hex(canonical.text);
    await this.store.put(sha256, canonical.text);
    const meta: FileMeta = {
      sha256,
      bytes,
      rawBytes: body.length,
      rawSha256,
      preview: preview(canonical.text),
      warnings,
      numericHints: canonical.numericHints,
      uploadedAt: new Date().toISOString(),
    };
    const files = await this.repo.addUploadFile(upload.id, fileName, meta);
    if (!files)
      throw new TestFileError(
        'UPLOAD_CLOSED',
        'This upload was committed or expired meanwhile',
      );
    this.texts.set(sha256, canonical.text); // judged soon on this server
    return {
      fileName,
      test,
      kind,
      rawBytes: body.length,
      bytes,
      sha256,
      rawSha256,
      preview: meta.preview,
      warnings,
      replaced,
    };
  }

  async deleteFile(
    orgId: number,
    questionId: number,
    uploadId: string,
    fileName: string,
  ) {
    parseFileName(fileName);
    await this.question(orgId, questionId);
    const upload = await this.openUpload(questionId, uploadId);
    if (!Object.prototype.hasOwnProperty.call(upload.files ?? {}, fileName)) {
      throw new TestFileError(
        'FILE_NOT_FOUND',
        `${fileName} is not in this upload`,
        { fileName },
      );
    }
    const files = await this.repo.removeUploadFile(upload.id, fileName);
    if (!files)
      throw new TestFileError(
        'UPLOAD_CLOSED',
        'This upload was committed or expired meanwhile',
      );
    return { fileName, removed: true };
  }

  async getSession(orgId: number, questionId: number, uploadId: string) {
    await this.question(orgId, questionId);
    const upload = await this.upload(questionId, uploadId);
    const status =
      upload.status === 'committed'
        ? 'committed'
        : this.isExpired(upload)
          ? 'expired'
          : 'open';
    const committedVersion = upload.committedTestSetId
      ? (await this.testSet(upload.committedTestSetId)).version
      : null;
    const testsUploaded = new Set(
      Object.keys(upload.files ?? {}).map((name) => parseFileName(name).test),
    ).size;
    return {
      uploadId: upload.id,
      status,
      baseVersion: upload.baseVersion,
      expiresAt: new Date(upload.expiresAt).toISOString(),
      signature: upload.signature,
      testCount: upload.testCount,
      testsUploaded,
      files: publicFiles(upload.files),
      committedVersion,
    };
  }

  private commitResult(set: TestSetRow, previousVersion: number | null) {
    return {
      version: set.version,
      testSetId: set.id,
      previousVersion,
      testCount: set.testCount,
      totalBytes: Number(set.totalBytes),
      tests: set.tests.map((t) => ({
        name: t.name,
        inBytes: t.in.bytes,
        outBytes: t.out.bytes,
      })),
    };
  }

  /** Publishes a session as a new version. `created` is false when it was already committed. */
  async commit(
    orgId: number,
    questionId: number,
    uploadId: string,
    userId: number,
    body: { baseVersion?: number | null },
  ): Promise<{
    created: boolean;
    result: ReturnType<TestFilesService['commitResult']>;
  }> {
    const question = await this.question(orgId, questionId);
    const upload = await this.upload(question.id, uploadId);
    if (upload.status === 'committed' && upload.committedTestSetId) {
      const set = await this.testSet(upload.committedTestSetId);
      return {
        created: false,
        result: this.commitResult(set, upload.baseVersion),
      };
    }
    if (this.isExpired(upload)) {
      throw new TestFileError(
        'UPLOAD_CLOSED',
        'This upload has expired; start a new one',
      );
    }
    if (
      body?.baseVersion !== undefined &&
      (body.baseVersion ?? null) !== (upload.baseVersion ?? null)
    ) {
      const active = question.activeTestSetId
        ? await this.testSet(question.activeTestSetId)
        : null;
      throw new TestFileError(
        'VERSION_CONFLICT',
        'This upload started from a different version than the one given',
        { currentVersion: active?.version ?? null },
      );
    }
    await this.assertMatchesInline(
      question.id,
      upload.signature,
      'SIGNATURE_CHANGED',
    );
    const { tests, totalBytes, numericHints } = pairFiles(
      upload.files,
      this.config,
      upload.testCount,
    );
    try {
      const { set, previousVersion } = await this.repo.commit(upload, {
        questionId: question.id,
        tests,
        testCount: tests.length,
        totalBytes,
        signature: upload.signature,
        numericHints: Object.keys(numericHints).length ? numericHints : null,
        uploadId: upload.id,
        createdBy: Number(userId),
      });
      this.sets.set(set.id, set);
      void this.prefetch(set.id);
      return { created: true, result: this.commitResult(set, previousVersion) };
    } catch (err) {
      // A repeated commit that raced the first one: answer with the first one's version.
      if (err?.code === '23505' || err instanceof TestFileError) {
        const again = await this.repo.findUpload(upload.id);
        if (again?.status === 'committed' && again.committedTestSetId) {
          const set = await this.testSet(again.committedTestSetId);
          return {
            created: false,
            result: this.commitResult(set, again.baseVersion),
          };
        }
      }
      throw err;
    }
  }

  /** The active version for the admin edit page, or null. */
  async activeSet(orgId: number, questionId: number) {
    const question = await this.question(orgId, questionId);
    if (!question.activeTestSetId) return null;
    const set = await this.testSet(question.activeTestSetId);
    return {
      version: set.version,
      testSetId: set.id,
      createdAt: new Date(set.createdAt).toISOString(),
      createdBy: Number(set.createdBy),
      signature: set.signature,
      testCount: set.testCount,
      totalBytes: Number(set.totalBytes),
      tests: set.tests.map((t) => ({
        name: t.name,
        in: { bytes: t.in.bytes, preview: t.in.preview },
        out: { bytes: t.out.bytes, preview: t.out.preview },
      })),
    };
  }

  // ------------------------------------------------------------ judge side

  // S3 is read once per file per server: files are named by their content
  // hash and never change, so the memory cache never goes stale, concurrent
  // requests for a missing file share one download, and a new version reuses
  // the files it shares with the previous one.
  private text(sha256: string): Promise<string> {
    return this.texts.getOrLoad(sha256, () => this.store.get(sha256));
  }

  private derived(key: string, make: () => Promise<string>): Promise<string> {
    return this.texts.getOrLoad(key, make);
  }

  /** stdin and expected output of every test in a version, for one language. */
  async judgeCases(
    testSetId: number,
    languageId: number,
  ): Promise<JudgeFileCase[]> {
    const set = await this.testSet(testSetId);
    const java = Number(languageId) === JAVA_LANGUAGE_ID;
    return mapLimit(set.tests, 8, async (test) => {
      if (!java) {
        const [stdin, expected] = await Promise.all([
          this.text(test.in.sha256),
          this.text(test.out.sha256),
        ]);
        return { name: test.name, stdin, expected };
      }
      const [stdin, expected] = await Promise.all([
        this.derived(`java:${set.id}:${test.name}:in`, async () =>
          javaInput(await this.text(test.in.sha256), set.signature),
        ),
        this.derived(`java:${set.id}:${test.name}:out`, async () =>
          javaOutput(await this.text(test.out.sha256), set.signature),
        ),
      ]);
      return { name: test.name, stdin, expected };
    });
  }

  /**
   * Loads a version's files into memory ahead of time (when a student opens
   * the question, after a commit), so even the first Run reads no S3. Never
   * throws: a failure only means the first Run loads them instead.
   */
  async prefetch(testSetId: number | null | undefined): Promise<void> {
    if (!testSetId) return;
    try {
      const set = await this.testSet(testSetId);
      await mapLimit(set.tests, 8, (test) =>
        Promise.all([this.text(test.in.sha256), this.text(test.out.sha256)]),
      );
    } catch (err) {
      this.logger.warn(`prefetch of test set ${testSetId}: ${err?.message}`);
    }
  }

  /** Numeric hints of a version, for the C++ starter code. */
  async numericHints(testSetId: number | null): Promise<NumericHints | null> {
    if (!testSetId) return null;
    try {
      return (await this.testSet(testSetId)).numericHints ?? null;
    } catch (err) {
      this.logger.warn(
        `numeric hints of test set ${testSetId}: ${err?.message}`,
      );
      return null;
    }
  }

  /** Uploaded-test counts by question id, for student-facing responses. */
  hiddenTestCounts(questionIds: number[]): Promise<Map<number, number>> {
    return this.repo.hiddenTestCounts(questionIds);
  }

  /** How many inline tests a question has (`client` may be a transaction). */
  inlineTestCount(questionId: number, client?: any): Promise<number> {
    return this.repo.inlineTestCount(Number(questionId), client);
  }

  /**
   * Refuses a change to a question's inline tests that would give them a
   * signature different from its uploaded tests (the starter code comes from
   * the first inline test). No inline tests left is fine: the uploaded version
   * then defines the parameters. `client` may be a transaction;
   * `excludeTestId` = a test about to be deleted.
   */
  async assertSignatureKept(
    questionId: number,
    client?: any,
    excludeTestId?: number,
  ): Promise<void> {
    const active = await this.repo.activeSignature(Number(questionId), client);
    if (!active) return;
    const first = await this.repo.firstInlineTest(
      Number(questionId),
      client,
      excludeTestId,
    );
    if (!first) return;
    if (!sameSignature(signatureOf(first), active)) {
      throw new TestFileError(
        'SIGNATURE_CHANGED',
        `This question has uploaded tests that use ${describeSignature(active)}, so its inline tests must use the same parameters and output type. ` +
          'Upload tests with the new parameters first, or keep the parameters as they are.',
        { expected: active },
      );
    }
  }

  async cleanupExpired(): Promise<number> {
    return this.repo.deleteExpiredUploads();
  }
}
