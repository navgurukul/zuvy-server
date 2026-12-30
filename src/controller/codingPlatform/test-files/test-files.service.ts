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
  inlineValueProblem,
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
  /** Discard the question's open session, if any, and start this one. */
  replaceOpen?: boolean;
}

/** "01", "02", ...: tests are numbered by position, with no gaps. */
const sequentialName = (index: number, total: number) =>
  String(index + 1).padStart(Math.max(2, String(total).length), '0');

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
   * A question's inline tests (if it has any) are judged with the same
   * program as the uploaded ones, so a declared signature must match every
   * one of them, not only the first.
   */
  private async assertMatchesInline(
    questionId: number,
    signature: Signature,
    code: TestFileErrorCode,
  ): Promise<void> {
    const tests = await this.repo.inlineTests(questionId);
    tests.forEach((test, index) => {
      const inline = signatureOf(test);
      if (!inline || sameSignature(inline, signature)) return;
      throw new TestFileError(
        code,
        code === 'SIGNATURE_CHANGED'
          ? `The question's inline tests changed after this upload started; test case ${index + 1} now uses ${describeSignature(inline)}. Start a new upload`
          : `Inline test case ${index + 1} of this question uses ${describeSignature(inline)}; declare the same parameters, types and output type`,
        { expected: inline, testCaseId: test.id },
      );
    });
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
      testCount < this.config.minTests ||
      testCount > this.config.maxTests
    ) {
      throw new TestFileError(
        'INVALID_TEST_COUNT',
        `testCount must be a whole number from ${this.config.minTests} to ${this.config.maxTests}`,
        { minimum: this.config.minTests, limit: this.config.maxTests },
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
    await this.clearOpenSession(question.id, body?.replaceOpen === true);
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

  /**
   * One session per question at a time, so adding tests, editing one and
   * changing the data types never overlap. An expired session is removed; a
   * live one is removed only when the caller asks (`replace`), otherwise the
   * caller gets it back to resume or abandon.
   */
  private async clearOpenSession(
    questionId: number,
    replace: boolean,
  ): Promise<void> {
    const open = await this.repo.findOpenUpload(questionId);
    if (!open) return;
    if (!replace && !this.isExpired(open)) {
      throw new TestFileError(
        'UPLOAD_IN_PROGRESS',
        'Another upload is open for this question; resume it or abandon it first',
        { upload: await this.sessionView(open) },
      );
    }
    await this.repo.deleteUpload(open.id);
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
    return this.sessionView(await this.upload(questionId, uploadId));
  }

  /** The question's open session, to resume after a closed tab; null if none. */
  async openSession(orgId: number, questionId: number) {
    const question = await this.question(orgId, questionId);
    const open = await this.repo.findOpenUpload(question.id);
    return open && !this.isExpired(open) ? this.sessionView(open) : null;
  }

  /** Discards an open session: nothing staged in it reaches the live tests. */
  async abandonSession(orgId: number, questionId: number, uploadId: string) {
    await this.question(orgId, questionId);
    const upload = await this.upload(questionId, uploadId);
    if (upload.status === 'committed') {
      throw new TestFileError(
        'UPLOAD_CLOSED',
        'This upload was already committed; there is nothing to abandon',
      );
    }
    await this.repo.deleteUpload(upload.id);
    return { uploadId: upload.id, abandoned: true };
  }

  /** The full text of one file staged in a session (to revisit a saved test). */
  async sessionFile(
    orgId: number,
    questionId: number,
    uploadId: string,
    fileName: string,
  ) {
    const { test, kind } = parseFileName(fileName);
    await this.question(orgId, questionId);
    const upload = await this.upload(questionId, uploadId);
    const meta = upload.files?.[fileName];
    if (!meta) {
      throw new TestFileError(
        'FILE_NOT_FOUND',
        `${fileName} is not in this upload`,
        { fileName },
      );
    }
    return this.fileView(fileName, test, kind, meta);
  }

  /**
   * A stored file in full. An input file holds exactly one line per
   * parameter, in order, so splitting it on line breaks gives the values.
   */
  private async fileView(
    fileName: string,
    test: string,
    kind: 'in' | 'out',
    meta: { sha256: string; bytes: number },
  ) {
    return {
      fileName,
      test,
      kind,
      bytes: meta.bytes,
      sha256: meta.sha256,
      text: await this.text(meta.sha256),
    };
  }

  private async sessionView(upload: UploadRow) {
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
      createdBy: Number(upload.createdBy),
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
    const paired = pairFiles(upload.files, this.config, upload.testCount);
    const { totalBytes, numericHints } = paired;
    // Published tests are numbered by position (01, 02, ...): a deleted test
    // leaves no gap, whatever the files were called while uploading.
    const tests = paired.tests.map((test, index) => ({
      ...test,
      name: sequentialName(index, paired.tests.length),
    }));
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

  /** The question's published version, checked against the version the client saw. */
  private async activeForChange(
    question: QuestionRow,
    baseVersion?: number | null,
  ): Promise<TestSetRow> {
    if (!question.activeTestSetId) {
      throw new TestFileError(
        'NO_ACTIVE_TESTS',
        'This question has no uploaded test cases',
      );
    }
    const active = await this.testSet(question.activeTestSetId);
    if (baseVersion !== undefined && (baseVersion ?? null) !== active.version) {
      throw new TestFileError(
        'VERSION_CONFLICT',
        `The tests are now at version ${active.version}; reload and try again`,
        { currentVersion: active.version },
      );
    }
    return active;
  }

  /** The full text of one file of the published version (to edit a test). */
  async activeFile(orgId: number, questionId: number, fileName: string) {
    const { test, kind } = parseFileName(fileName);
    const question = await this.question(orgId, questionId);
    const active = await this.activeForChange(question);
    const entry = active.tests.find((t) => t.name === test);
    if (!entry) {
      throw new TestFileError(
        'FILE_NOT_FOUND',
        `${fileName} is not in the published tests`,
        { fileName },
      );
    }
    return this.fileView(fileName, test, kind, entry[kind]);
  }

  /**
   * Publishes `files` as the next version in one step, for a change that needs
   * no new values from the admin (delete a test, remove inputs). An open
   * session blocks it, the same as it blocks a second session.
   */
  private async publishDirect(
    orgId: number,
    question: QuestionRow,
    userId: number,
    active: TestSetRow,
    signature: Signature,
    files: Record<string, FileMeta>,
    testCount: number,
  ) {
    await this.clearOpenSession(question.id, false);
    const uploadId = randomUUID();
    await this.repo.createUpload({
      id: uploadId,
      questionId: question.id,
      baseVersion: active.version,
      signature,
      testCount,
      files,
      createdBy: Number(userId),
      expiresAt: new Date(Date.now() + this.config.sessionTtlMs).toISOString(),
    });
    try {
      const { result } = await this.commit(
        orgId,
        question.id,
        uploadId,
        userId,
        {},
      );
      return result;
    } catch (err) {
      // Nothing was published: don't leave the session blocking the question.
      await this.repo.deleteUpload(uploadId).catch(() => undefined);
      throw err;
    }
  }

  /**
   * Deletes one test of the published version; the tests after it move up one
   * number. Published as a new version, so a running submission is unaffected.
   */
  async deleteTest(
    orgId: number,
    questionId: number,
    userId: number,
    testName: string,
    baseVersion?: number | null,
  ) {
    const question = await this.question(orgId, questionId);
    const active = await this.activeForChange(question, baseVersion);
    const kept = active.tests.filter((t) => t.name !== testName);
    if (kept.length === active.tests.length) {
      throw new TestFileError(
        'TEST_NOT_FOUND',
        `Test case ${String(testName).slice(0, 80)} is not in the published tests`,
        { testName: String(testName).slice(0, 80) },
      );
    }
    if (kept.length < this.config.minTests) {
      throw new TestFileError(
        'TOO_FEW_TESTS',
        `A question needs at least ${this.config.minTests} test cases; add another before deleting this one`,
        { minimum: this.config.minTests, remaining: kept.length },
      );
    }
    const files = this.filesFromSet({ ...active, tests: kept });
    return this.publishDirect(
      orgId,
      question,
      userId,
      active,
      active.signature,
      files,
      kept.length,
    );
  }

  /**
   * Removes inputs from the published tests: the same tests without those
   * values, as a new version. `inputs` is the new list, each entry naming the
   * position (`from`) it had before; types and the output type stay as they
   * are. A change of type needs new values, so it goes through a session.
   */
  async removeInputs(
    orgId: number,
    questionId: number,
    userId: number,
    body: {
      inputs: { name?: string; from: number }[];
      baseVersion?: number | null;
    },
  ) {
    const question = await this.question(orgId, questionId);
    const active = await this.activeForChange(question, body?.baseVersion);
    const old = active.signature.inputs;
    const list = Array.isArray(body?.inputs) ? body.inputs : [];
    const keep = list.map((input) => Number(input?.from));
    const ordered = keep.every(
      (from, i) =>
        Number.isInteger(from) &&
        from >= 0 &&
        from < old.length &&
        (i === 0 || from > keep[i - 1]),
    );
    if (!ordered || keep.length === 0 || keep.length >= old.length) {
      throw new TestFileError(
        'INVALID_SIGNATURE',
        `Send the inputs to keep, in their current order, each with "from" = its current position (0 to ${old.length - 1}); at least one input must stay and at least one must go`,
        { current: old },
      );
    }
    const signature = validateSignature({
      inputs: keep.map((from, i) => ({
        name: list[i].name ?? old[from].name,
        type: old[from].type,
      })),
      output: active.signature.output,
    });
    await this.assertMatchesInline(
      question.id,
      signature,
      'SIGNATURE_MISMATCH',
    );

    const outputHints: NumericHints = active.numericHints?.$return
      ? { $return: 'double' }
      : {};
    const files: Record<string, FileMeta> = {};
    await mapLimit(active.tests, 4, async (test) => {
      // A stored input file has exactly one line per parameter.
      const lines = (await this.text(test.in.sha256)).split('\n');
      if (lines.length !== old.length) {
        throw new Error(
          `stored inputs of test ${test.name} do not match its ${old.length} parameters`,
        );
      }
      const canonical = canonicalInput(
        keep.map((from) => lines[from]).join('\n'),
        signature,
        `${test.name}.in`,
      );
      const sha256 = sha256Hex(canonical.text);
      await this.store.put(sha256, canonical.text);
      this.texts.set(sha256, canonical.text);
      files[`${test.name}.in`] = {
        sha256,
        bytes: Buffer.byteLength(canonical.text),
        preview: preview(canonical.text),
        warnings: [],
        numericHints: canonical.numericHints,
        fromVersion: active.version,
      };
      files[`${test.name}.out`] = {
        ...test.out,
        warnings: [],
        numericHints: outputHints,
        fromVersion: active.version,
      };
    });
    return this.publishDirect(
      orgId,
      question,
      userId,
      active,
      signature,
      files,
      active.tests.length,
    );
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
   * Refuses a change to the inline tests of a question that has uploaded
   * tests, unless every inline test uses the uploaded tests' parameters and
   * output type and its values fit those types (all of them are judged with
   * the same program). A question without uploaded tests is not checked, and
   * no inline tests left is fine. `client` may be a transaction;
   * `excludeTestId` = a test about to be deleted.
   */
  async assertSignatureKept(
    questionId: number,
    client?: any,
    excludeTestId?: number,
  ): Promise<void> {
    const active = await this.repo.activeSignature(Number(questionId), client);
    if (!active) return;
    const tests = await this.repo.inlineTests(
      Number(questionId),
      client,
      excludeTestId,
    );
    tests.forEach((test, index) => {
      if (!sameSignature(signatureOf(test), active)) {
        throw new TestFileError(
          'SIGNATURE_CHANGED',
          `This question has uploaded tests that use ${describeSignature(active)}, so every inline test must use the same parameters and output type; test case ${index + 1} does not. ` +
            'Upload tests with the new parameters first, or keep the parameters as they are.',
          { expected: active, testCaseId: test.id },
        );
      }
      // A delete adds no values, so it is never refused for the values of
      // the tests that stay.
      const problem =
        excludeTestId === undefined ? inlineValueProblem(test) : null;
      if (problem) {
        throw new TestFileError(
          'BAD_VALUE',
          `Test case ${index + 1}: ${problem}`,
          { testCaseId: test.id },
        );
      }
    });
  }

  async cleanupExpired(): Promise<number> {
    return this.repo.deleteExpiredUploads();
  }
}
