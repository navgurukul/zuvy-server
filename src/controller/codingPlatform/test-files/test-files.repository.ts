// Database access for uploaded tests (migration 0050). Metadata only: the
// files themselves are in S3 (TestFileStore).

import { Injectable, Logger } from '@nestjs/common';
import { and, asc, eq, gt, inArray, lt, sql } from 'drizzle-orm';
import { db } from '../../../db/index';
import {
  zuvyCodingQuestions,
  zuvyCodingTestSets,
  zuvyCodingTestUploads,
  zuvyTestCases,
} from '../../../../drizzle/schema';
import { TestFileError } from './test-files.errors';
import type {
  FileMeta,
  NumericHints,
  Signature,
  TestEntry,
} from './test-files.format';

export interface QuestionRow {
  id: number;
  orgId: number;
  activeTestSetId: number | null;
}

export interface TestSetRow {
  id: number;
  questionId: number;
  version: number;
  tests: TestEntry[];
  testCount: number;
  totalBytes: number;
  signature: Signature;
  numericHints: NumericHints | null;
  uploadId: string;
  createdBy: number;
  createdAt: string;
}

export interface UploadRow {
  id: string;
  questionId: number;
  baseVersion: number | null;
  signature: Signature;
  testCount: number;
  files: Record<string, FileMeta>;
  status: 'open' | 'committed';
  committedTestSetId: number | null;
  createdBy: number;
  createdAt: string;
  expiresAt: string;
}

export interface NewTestSet {
  questionId: number;
  tests: TestEntry[];
  testCount: number;
  totalBytes: number;
  signature: Signature;
  numericHints: NumericHints | null;
  uploadId: string;
  createdBy: number;
}

@Injectable()
export class TestFilesRepository {
  async findQuestion(questionId: number): Promise<QuestionRow | null> {
    const rows = await db
      .select({
        id: zuvyCodingQuestions.id,
        orgId: zuvyCodingQuestions.orgId,
        activeTestSetId: zuvyCodingQuestions.activeTestSetId,
      })
      .from(zuvyCodingQuestions)
      .where(eq(zuvyCodingQuestions.id, questionId))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * A question's inline tests, oldest first (the first one gives the starter
   * code its parameters). `excludeTestId` = a test about to be deleted.
   */
  async inlineTests(
    questionId: number,
    client: any = db,
    excludeTestId?: number,
  ): Promise<{ id: number; inputs: unknown; expectedOutput: unknown }[]> {
    const where = excludeTestId
      ? and(
          eq(zuvyTestCases.questionId, questionId),
          sql`${zuvyTestCases.id} <> ${excludeTestId}`,
        )
      : eq(zuvyTestCases.questionId, questionId);
    return client
      .select({
        id: zuvyTestCases.id,
        inputs: zuvyTestCases.inputs,
        expectedOutput: zuvyTestCases.expectedOutput,
      })
      .from(zuvyTestCases)
      .where(where)
      .orderBy(asc(zuvyTestCases.id));
  }

  /** How many inline (JSONB) tests a question has. */
  async inlineTestCount(questionId: number, client: any = db): Promise<number> {
    const rows = await client
      .select({ count: sql<number>`count(*)::int` })
      .from(zuvyTestCases)
      .where(eq(zuvyTestCases.questionId, questionId));
    return Number(rows[0]?.count ?? 0);
  }

  /** The signature of the question's active version, or null without one. */
  async activeSignature(
    questionId: number,
    client: any = db,
  ): Promise<Signature | null> {
    const rows = await client
      .select({ signature: zuvyCodingTestSets.signature })
      .from(zuvyCodingQuestions)
      .innerJoin(
        zuvyCodingTestSets,
        eq(zuvyCodingTestSets.id, zuvyCodingQuestions.activeTestSetId),
      )
      .where(eq(zuvyCodingQuestions.id, questionId))
      .limit(1);
    return (rows[0]?.signature as Signature) ?? null;
  }

  async findTestSet(id: number): Promise<TestSetRow | null> {
    const rows = await db
      .select()
      .from(zuvyCodingTestSets)
      .where(eq(zuvyCodingTestSets.id, id))
      .limit(1);
    return (rows[0] as unknown as TestSetRow) ?? null;
  }

  /** Number of uploaded tests in each question's active version (absent = none). */
  async hiddenTestCounts(questionIds: number[]): Promise<Map<number, number>> {
    const ids = [
      ...new Set(questionIds.map(Number).filter((id) => Number.isInteger(id))),
    ];
    if (ids.length === 0) return new Map();
    const rows = await db
      .select({
        questionId: zuvyCodingQuestions.id,
        testCount: zuvyCodingTestSets.testCount,
      })
      .from(zuvyCodingQuestions)
      .innerJoin(
        zuvyCodingTestSets,
        eq(zuvyCodingTestSets.id, zuvyCodingQuestions.activeTestSetId),
      )
      .where(inArray(zuvyCodingQuestions.id, ids));
    return new Map(rows.map((r) => [r.questionId, r.testCount]));
  }

  async createUpload(row: {
    id: string;
    questionId: number;
    baseVersion: number | null;
    signature: Signature;
    testCount: number;
    files: Record<string, FileMeta>;
    createdBy: number;
    expiresAt: string;
  }): Promise<void> {
    try {
      await db
        .insert(zuvyCodingTestUploads)
        .values({ ...row, status: 'open' } as any);
    } catch (err: any) {
      // The unique index allows one open session per question; two requests at
      // the same moment end here instead of both passing the service's check.
      if ((err?.code ?? err?.cause?.code) === '23505') {
        throw new TestFileError(
          'UPLOAD_IN_PROGRESS',
          'Another upload is open for this question; resume it or abandon it first',
        );
      }
      throw err;
    }
  }

  /** The question's open session, expired or not (at most one exists). */
  async findOpenUpload(questionId: number): Promise<UploadRow | null> {
    const rows = await db
      .select()
      .from(zuvyCodingTestUploads)
      .where(
        and(
          eq(zuvyCodingTestUploads.questionId, questionId),
          eq(zuvyCodingTestUploads.status, 'open'),
        ),
      )
      .limit(1);
    return (rows[0] as unknown as UploadRow) ?? null;
  }

  /** Discards an open session (its staged files are simply left unused). */
  async deleteUpload(id: string): Promise<boolean> {
    const rows = await db
      .delete(zuvyCodingTestUploads)
      .where(
        and(
          eq(zuvyCodingTestUploads.id, id),
          eq(zuvyCodingTestUploads.status, 'open'),
        ),
      )
      .returning({ id: zuvyCodingTestUploads.id });
    return rows.length > 0;
  }

  async findUpload(id: string): Promise<UploadRow | null> {
    const rows = await db
      .select()
      .from(zuvyCodingTestUploads)
      .where(eq(zuvyCodingTestUploads.id, id))
      .limit(1);
    return (rows[0] as unknown as UploadRow) ?? null;
  }

  private openUpload(id: string) {
    return and(
      eq(zuvyCodingTestUploads.id, id),
      eq(zuvyCodingTestUploads.status, 'open'),
      gt(zuvyCodingTestUploads.expiresAt, sql`now()`),
    );
  }

  /**
   * Adds or replaces one file entry in an open session, in a single statement
   * so parallel uploads can't overwrite each other. Null if the session closed.
   */
  async addUploadFile(
    id: string,
    fileName: string,
    meta: FileMeta,
  ): Promise<Record<string, FileMeta> | null> {
    const rows = await db
      .update(zuvyCodingTestUploads)
      .set({
        files: sql`${zuvyCodingTestUploads.files} || jsonb_build_object(${fileName}::text, ${JSON.stringify(meta)}::jsonb)`,
      } as any)
      .where(this.openUpload(id))
      .returning({ files: zuvyCodingTestUploads.files });
    return (rows[0]?.files as Record<string, FileMeta>) ?? null;
  }

  /** Removes one file entry from an open session. Null if the session closed or lacks the file. */
  async removeUploadFile(
    id: string,
    fileName: string,
  ): Promise<Record<string, FileMeta> | null> {
    const rows = await db
      .update(zuvyCodingTestUploads)
      .set({
        files: sql`${zuvyCodingTestUploads.files} - ${fileName}::text`,
      } as any)
      .where(
        and(
          this.openUpload(id),
          sql`(${zuvyCodingTestUploads.files} -> ${fileName}::text) IS NOT NULL`,
        ),
      )
      .returning({ files: zuvyCodingTestUploads.files });
    return (rows[0]?.files as Record<string, FileMeta>) ?? null;
  }

  /**
   * Publishes a session as the question's next version, in one transaction:
   * checks the active version is still the one the session started from,
   * inserts version N+1, points the question at it and closes the session.
   */
  async commit(
    upload: Pick<UploadRow, 'id' | 'questionId' | 'baseVersion'>,
    set: NewTestSet,
  ): Promise<{ set: TestSetRow; previousVersion: number | null }> {
    return db.transaction(async (tx) => {
      const questions = await tx
        .select({ activeTestSetId: zuvyCodingQuestions.activeTestSetId })
        .from(zuvyCodingQuestions)
        .where(eq(zuvyCodingQuestions.id, upload.questionId))
        .for('update');
      if (questions.length === 0) {
        throw new TestFileError(
          'QUESTION_NOT_FOUND',
          'Coding question not found',
        );
      }
      const activeId = questions[0].activeTestSetId;
      let currentVersion: number | null = null;
      if (activeId) {
        const active = await tx
          .select({ version: zuvyCodingTestSets.version })
          .from(zuvyCodingTestSets)
          .where(eq(zuvyCodingTestSets.id, activeId));
        currentVersion = active[0]?.version ?? null;
      }
      if (currentVersion !== (upload.baseVersion ?? null)) {
        throw new TestFileError(
          'VERSION_CONFLICT',
          `Someone published version ${currentVersion} of these tests after this upload started; reload and upload again`,
          { currentVersion },
        );
      }
      const [{ next }] = await tx
        .select({
          next: sql<number>`coalesce(max(${zuvyCodingTestSets.version}), 0) + 1`,
        })
        .from(zuvyCodingTestSets)
        .where(eq(zuvyCodingTestSets.questionId, upload.questionId));
      const [created] = await tx
        .insert(zuvyCodingTestSets)
        .values({ ...set, version: Number(next) } as any)
        .returning();
      await tx
        .update(zuvyCodingQuestions)
        .set({ activeTestSetId: created.id } as any)
        .where(eq(zuvyCodingQuestions.id, upload.questionId));
      const closed = await tx
        .update(zuvyCodingTestUploads)
        .set({ status: 'committed', committedTestSetId: created.id } as any)
        .where(
          and(
            eq(zuvyCodingTestUploads.id, upload.id),
            eq(zuvyCodingTestUploads.status, 'open'),
          ),
        )
        .returning({ id: zuvyCodingTestUploads.id });
      if (closed.length === 0) {
        throw new TestFileError(
          'UPLOAD_CLOSED',
          'This upload was already committed or has expired',
        );
      }
      return {
        set: created as unknown as TestSetRow,
        previousVersion: currentVersion,
      };
    });
  }

  /** Deletes open sessions past their expiry; returns how many. */
  async deleteExpiredUploads(): Promise<number> {
    const rows = await db
      .delete(zuvyCodingTestUploads)
      .where(
        and(
          eq(zuvyCodingTestUploads.status, 'open'),
          lt(zuvyCodingTestUploads.expiresAt, sql`now()`),
        ),
      )
      .returning({ id: zuvyCodingTestUploads.id });
    return rows.length;
  }
}

/**
 * Sets `hiddenTestCount` (uploaded tests in the active version, 0 if none) on
 * each coding question in a student-facing response, matched by its `id`.
 * The count is informational: a failure leaves the questions as they were.
 */
export async function attachHiddenTestCounts(
  questions: any[] | null | undefined,
): Promise<void> {
  if (!Array.isArray(questions) || questions.length === 0) return;
  try {
    const counts = await new TestFilesRepository().hiddenTestCounts(
      questions.map((q) => q?.id),
    );
    for (const question of questions) {
      if (question && question.id !== undefined) {
        question.hiddenTestCount = counts.get(Number(question.id)) ?? 0;
      }
    }
  } catch (err) {
    Logger.warn(`hidden test counts: ${err?.message}`);
  }
}
