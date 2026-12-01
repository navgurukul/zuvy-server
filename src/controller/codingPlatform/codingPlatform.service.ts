import { Injectable, Logger } from '@nestjs/common';
import { db } from '../../db/index';
import { and, eq, notInArray, sql } from 'drizzle-orm';
import axios from 'axios';
import { SubmitCodeDto, CreateProblemDto } from './dto/codingPlatform.dto';
import * as _ from 'lodash';
import {
  zuvyCodingQuestions,
  zuvyPracticeCode,
  zuvyTestCases,
  zuvyTestCasesSubmission,
} from '../../../drizzle/schema';
import { generateTemplates } from '../../helpers/index';
import { generateCppTemplate } from '../../helpers/cpp/generateCpp';
import { STATUS_CODES } from '../../helpers/index';
import { helperVariable } from 'src/constants/helper';
import { TestFilesService } from './test-files/test-files.service';
import { TestFileError } from './test-files/test-files.errors';
import {
  formatForJavaStrict,
  hintSamples,
  inlineCase,
  templateParameters,
} from './test-files/test-files.format';
import {
  Judge0Error,
  JudgeCase,
  rapidApiJudge0,
  RunOptions,
  runOnJudge0,
  truncateText,
} from './judge0';

// Difficulty Points Mapping
let { ACCEPTED, SUBMIT, RUN, WAIT_API_RESPONSE } = helperVariable;
const { RAPID_BASE_URL, RAPID_API_KEY, RAPID_HOST } = process.env; // INPORTING env VALUSE ZUVY_CONTENT

/**
 * What a student sees of an uploaded (hidden) test's result: pass or fail,
 * time and memory, and the compile output on a compilation error. Never its
 * input, expected output or the program's output.
 */
function hiddenResult(entry: any) {
  return {
    name: entry.testName,
    testName: entry.testName,
    hidden: true,
    status: entry.status,
    time: entry.time,
    memory: entry.memory,
    ...(entry.compileOutput ? { compileOutput: entry.compileOutput } : {}),
  };
}

@Injectable()
export class CodingPlatformService {
  private readonly judge0 = rapidApiJudge0();
  private batchSizeLookup: Promise<number> | null = null;

  constructor(private readonly testFiles: TestFilesService) {}

  formatForJavaStrict(jsData) {
    return formatForJavaStrict(jsData);
  }

  /** Judge0's batch size: JUDGE0_MAX_BATCH_SIZE, else GET /config_info (asked once), else 20. */
  private maxBatchSize(): Promise<number> {
    if (!this.batchSizeLookup) {
      const fromEnv = Number(process.env.JUDGE0_MAX_BATCH_SIZE);
      this.batchSizeLookup =
        Number.isInteger(fromEnv) && fromEnv > 0
          ? Promise.resolve(fromEnv)
          : this.judge0
              .configInfo()
              .then((info) => {
                const size = Number(info?.max_submission_batch_size);
                return Number.isInteger(size) && size > 0 ? size : 20;
              })
              .catch(() => 20);
    }
    return this.batchSizeLookup;
  }

  private async judgeOptions(): Promise<RunOptions> {
    const batchMb = Number(process.env.JUDGE0_MAX_BATCH_MB);
    const parallel = Number(process.env.JUDGE0_PARALLEL_BATCHES);
    return {
      maxBatchSize: await this.maxBatchSize(),
      maxBatchBytes:
        (Number.isFinite(batchMb) && batchMb > 0 ? batchMb : 8) * 1024 * 1024,
      parallelBatches:
        Number.isInteger(parallel) && parallel > 0 ? parallel : 2,
      pollIntervalMs: 500,
      pollAttempts: 30,
    };
  }

  /**
   * Runs the code on ALL of the question's tests, on Run and on Submit: the
   * inline tests and the uploaded tests of the active version (read from
   * memory, not S3, after the first load on each server). Students see pass or
   * fail for every test, so they know before submitting that one fails
   * (docs/test-case-upload.md, "Judging").
   */
  async submitCodeBatch(
    sourceCode: SubmitCodeDto,
    codingOutsourseId: number,
  ): Promise<any> {
    const [error, question] = await this.getCodingQuestion(
      codingOutsourseId,
      undefined,
      false,
    );
    if (error) {
      return [error];
    }
    const testCasesArray = Array.isArray(question.data.testCases)
      ? question.data.testCases
      : [];
    const testSetId = question.data.activeTestSetId ?? null;
    if (testCasesArray.length === 0 && !testSetId) {
      return [
        {
          statusCode: STATUS_CODES.BAD_REQUEST,
          message: 'Question has no test cases to execute',
        },
      ];
    }

    try {
      const languageId = sourceCode.languageId;
      const cases: (JudgeCase & { testcastId?: number; testName?: string })[] =
        testCasesArray.map((testCase) => ({
          ...inlineCase(testCase, languageId),
          hidden: false,
          testcastId: testCase.id,
        }));
      if (testSetId) {
        const files = await this.testFiles.judgeCases(testSetId, languageId);
        for (const file of files) {
          cases.push({
            stdin: file.stdin,
            expected: file.expected,
            hidden: true,
            testName: file.name,
          });
        }
      }

      const results = await runOnJudge0(
        this.judge0,
        sourceCode.sourceCode,
        languageId,
        cases,
        await this.judgeOptions(),
      );

      const testSubmission = cases.map((testCase, index) => {
        const result = results[index];
        if (testCase.hidden) {
          // Hidden tests never return their input, expected output or stdout.
          return {
            testcastId: null,
            testSetId,
            testName: testCase.testName,
            hidden: true,
            status: result.status,
            token: result.token,
            memory: result.memory,
            time: result.time,
            compileOutput: result.compileOutput ?? null,
            languageId,
          };
        }
        return {
          testcastId: testCase.testcastId,
          status: result.status,
          token: result.token,
          stdout: result.stdout ?? null,
          stderr: result.stderr ?? null,
          memory: result.memory,
          compileOutput: result.compileOutput ?? null,
          time: result.time,
          stdIn: truncateText(testCase.stdin),
          languageId,
          expectedOutput: truncateText(testCase.expected),
        };
      });

      return [
        null,
        {
          statusCode: STATUS_CODES.OK,
          message: 'Code submitted successfully',
          data: testSubmission,
        },
      ];
    } catch (error) {
      if (!(error instanceof Judge0Error)) {
        Logger.error(`submitCodeBatch failed: ${error?.message}`);
      }
      return [{ statusCode: STATUS_CODES.BAD_REQUEST, message: error.message }];
    }
  }

  async submitPracticeCode(
    questionId: number,
    sourceCode,
    action,
    userId,
    submissionId,
    codingOutsourseId,
    chapterId,
  ): Promise<any> {
    try {
      if (![RUN, SUBMIT].includes(action.toLowerCase())) {
        return [
          { statusCode: STATUS_CODES.BAD_REQUEST, message: 'Invalid action' },
        ];
      }
      // Run and Submit execute the same tests: all of them.
      const [err, testcasesSubmission] = await this.submitCodeBatch(
        sourceCode,
        questionId,
      );
      if (err) {
        return [err];
      }
      if (
        !testcasesSubmission?.data ||
        !Array.isArray(testcasesSubmission.data) ||
        testcasesSubmission.data.length === 0
      ) {
        return [
          {
            statusCode: STATUS_CODES.BAD_REQUEST,
            message: 'No test case submission results found',
          },
        ];
      }
      if (testcasesSubmission.data[0].stderr && action != SUBMIT) {
        return [
          null,
          {
            statusCode: STATUS_CODES.CONFLICT,
            message: `${action} ${testcasesSubmission.data[0].status}`,
            data: [testcasesSubmission.data[0]],
          },
        ];
      }
      let insertValues;
      if (testcasesSubmission.data.length > 0) {
        insertValues = {
          status: ACCEPTED,
          sourceCode: sourceCode.sourceCode,
          programLangId: sourceCode.languageId,
        };
      } else {
        insertValues = { status: 'Error', sourceCode: sourceCode.sourceCode };
      }

      for (let testSub of testcasesSubmission.data) {
        if (testSub.status !== ACCEPTED) {
          insertValues['status'] = testSub.status;
          break;
        }
      }
      if (action === RUN) {
        // i want to update the last submission sourceCode where last submission sourceCode
        let queryString = sql`${zuvyPracticeCode.questionId} = ${questionId} AND ${zuvyPracticeCode.userId} = ${userId} AND ${zuvyPracticeCode.action} = ${action}`;
        if (submissionId) {
          queryString = sql`${queryString} AND ${zuvyPracticeCode.submissionId} = ${submissionId} AND ${zuvyPracticeCode.codingOutsourseId} = ${codingOutsourseId}`;
        }
        let response = await db.query.zuvyPracticeCode.findMany({
          where: queryString,
          columns: {
            id: true,
            status: true,
          },
        });
        if (response.length === 0) {
          insertValues['userId'] = userId;
          insertValues['questionId'] = questionId;
          insertValues['action'] = action;
          if (submissionId) {
            insertValues['submissionId'] = submissionId;
          }
          if (codingOutsourseId) {
            insertValues['codingOutsourseId'] = codingOutsourseId;
          }
          if (chapterId) {
            insertValues['chapterId'] = chapterId;
          }
          await db.insert(zuvyPracticeCode).values(insertValues).returning();
        } else {
          await db
            .update(zuvyPracticeCode)
            .set(insertValues)
            .where(sql`${zuvyPracticeCode.id} = ${response[0].id}`)
            .returning();
        }
        return [
          null,
          {
            statusCode: STATUS_CODES.OK,
            message: `${action} ${testcasesSubmission.data[0].status}`,
            data: testcasesSubmission.data.map((entry) =>
              entry.hidden ? hiddenResult(entry) : entry,
            ),
          },
        ];
      }
      insertValues['userId'] = userId;
      insertValues['questionId'] = questionId;
      insertValues['action'] = action;
      if (submissionId) {
        insertValues['submissionId'] = submissionId;
      }
      if (codingOutsourseId) {
        insertValues['codingOutsourseId'] = codingOutsourseId;
      }
      if (chapterId) {
        insertValues['chapterId'] = chapterId;
      }
      let practiceSubmission = await db
        .insert(zuvyPracticeCode)
        .values(insertValues)
        .returning();

      // stdout/stderr arrive cut to 8 KB; uploaded (hidden) tests store only
      // their status, time and memory, keyed by version and test name.
      let testcasesSubmissionInsert = testcasesSubmission.data.map(
        (testcase) => {
          return {
            submissionId: practiceSubmission[0].id,
            testcastId: testcase.testcastId,
            testSetId: testcase.testSetId ?? null,
            testName: testcase.testName ?? null,
            status: testcase.status,
            token: testcase.token,
            stdout: testcase.stdout ?? null,
            stderr: testcase.stderr ?? null,
            memory: testcase.memory,
            time: testcase.time,
            compileOutput: testcase.compileOutput,
            stdIn: testcase.stdIn,
            expectedOutput: testcase.expectedOutput,
            languageId: testcase.languageId,
          };
        },
      );
      let test_Submission = await db
        .insert(zuvyTestCasesSubmission)
        .values(testcasesSubmissionInsert)
        .returning();
      if (test_Submission.length !== 0) {
        return [
          null,
          {
            statusCode: STATUS_CODES.OK,
            message: `${action} ${testcasesSubmission.data[0].status}`,
            data: testcasesSubmissionInsert.map((row, index) =>
              testcasesSubmission.data[index].hidden
                ? { submissionId: row.submissionId, ...hiddenResult(row) }
                : row,
            ),
          },
        ];
      } else {
        return [
          {
            statusCode: STATUS_CODES.BAD_REQUEST,
            message: 'Error in submitting code',
          },
        ];
      }
    } catch (error) {
      return [{ statusCode: STATUS_CODES.BAD_REQUEST, message: error.message }];
    }
  }

  async getPracticeCode(
    questionId,
    userId,
    submissionId,
    codingOutsourseId,
    chapterId,
  ): Promise<any> {
    try {
      let queryString;
      if (isNaN(submissionId)) {
        queryString = sql`${zuvyPracticeCode.questionId} = ${questionId} AND ${zuvyPracticeCode.userId} = ${userId} AND ${zuvyPracticeCode.submissionId} IS NULL`;

        // Add chapterId filter if provided
        if (chapterId) {
          queryString = sql`${queryString} AND ${zuvyPracticeCode.chapterId} = ${chapterId}`;
        }
      } else {
        queryString = sql`${zuvyPracticeCode.questionId} = ${questionId} AND ${zuvyPracticeCode.userId} = ${userId} AND ${zuvyPracticeCode.submissionId} = ${submissionId} AND ${zuvyPracticeCode.codingOutsourseId} = ${codingOutsourseId}`;

        // Add chapterId filter if provided
        if (chapterId) {
          queryString = sql`${queryString} AND ${zuvyPracticeCode.chapterId} = ${chapterId}`;
        }
      }

      let response = await db.query.zuvyPracticeCode.findMany({
        where: queryString,
        columns: {
          id: true,
          status: true,
          action: true,
          questionId: true,
          submissionId: true,
          codingOutsourseId: true,
          chapterId: true,
          createdAt: true,
          programLangId: true,
          sourceCode: true,
        },
        with: {
          questionDetail: true,
          TestCasesSubmission: {
            with: {
              testCases: true,
            },
          },
        },
        limit: 1,
        orderBy: (zuvyPracticeCode, { sql }) =>
          sql`${zuvyPracticeCode.id} DESC`,
      });

      if (response.length === 0) {
        return [
          {
            statusCode: STATUS_CODES.OK,
            message: 'No practice code available for the given question',
          },
        ];
      } else {
        const practiceCode = response[0];

        // Construct response data with languageId after sourceCode
        const responseData = {
          id: practiceCode.id,
          status: practiceCode.status,
          action: practiceCode.action,
          questionId: practiceCode.questionId,
          submissionId: practiceCode.submissionId,
          codingOutsourseId: practiceCode.codingOutsourseId,
          chapterId: practiceCode.chapterId,
          createdAt: practiceCode.createdAt,
          programLangId: practiceCode.programLangId,
          sourceCode: practiceCode.sourceCode,
          ...(practiceCode.action === 'run' && {
            languageId: Number(practiceCode.programLangId),
          }),
          questionDetail: practiceCode.questionDetail,
          // Removing languageId from TestCasesSubmission; results of uploaded
          // tests (testSetId set, testCases null) are marked hidden.
          TestCasesSubmission: practiceCode.TestCasesSubmission?.map(
            ({ languageId, ...rest }) =>
              rest.testSetId ? { ...rest, hidden: true } : rest,
          ),
        };

        return [
          null,
          {
            statusCode: STATUS_CODES.OK,
            message: 'Practice code fetched successfully',
            data: responseData,
          },
        ];
      }
    } catch (error) {
      return [
        {
          statusCode: STATUS_CODES.BAD_REQUEST,
          message: error.message,
        },
      ];
    }
  }

  async getTestCasesSubmission(TestCasesSubmission: any): Promise<any> {
    try {
      const submissionsInfoPromises = TestCasesSubmission.map(
        async (submission: any) => {
          const options = {
            method: 'GET',
            url: `${RAPID_BASE_URL}/submissions/${submission.token}?base64_encoded=false&fields=*`,
            headers: {
              'X-RapidAPI-Key': RAPID_API_KEY,
              'X-RapidAPI-Host': RAPID_HOST,
            },
          };
          const response = await axios.request(options);
          let status = response.data.status?.description;
          return { ...submission, ...response.data, status };
        },
      );
      const submission = await Promise.all(submissionsInfoPromises);
      if (submission.length === 0) {
        return [
          {
            message: 'No submission available for the given submissionId',
            statusCode: STATUS_CODES.NOT_FOUND,
          },
        ];
      }

      return [
        null,
        {
          message: 'All submission by submission id',
          data: submission,
          statusCode: STATUS_CODES.OK,
        },
      ];
    } catch (error) {
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }

  async getCodeInfo(tokens) {
    const options = {
      method: 'GET',
      url: `${RAPID_BASE_URL}/submissions/batch?tokens=${tokens.join(',')}&base64_encoded=false&fields=token,stdout,stderr,status_id,language_id,source_code,status,memory,time,compile_output,expected_output,language_id,stdin`,

      headers: {
        'X-RapidAPI-Key': RAPID_API_KEY,
        'X-RapidAPI-Host': RAPID_HOST,
      },
    };

    try {
      const response = await axios.request(options);
      return [
        null,
        {
          statusCode: STATUS_CODES.OK,
          message: 'Code submitted successfully',
          data: response.data,
        },
      ];
    } catch (error) {
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }

  // token test case sourse code
  async getSourceCodeByToken(token: string): Promise<any> {
    try {
      const options = {
        method: 'GET',
        url: `${RAPID_BASE_URL}/submissions/${token}?base64_encoded=true&fields=source_code,stdout,stderr,status_id,language_id,created_at,finished_at,compile_output,`,
        headers: {
          'X-RapidAPI-Key': RAPID_API_KEY,
          'X-RapidAPI-Host': RAPID_HOST,
        },
      };
      const response = await axios.request(options);
      return [
        null,
        {
          message: 'Code fetched successfully',
          data: response.data,
          statusCode: STATUS_CODES.OK,
        },
      ];
    } catch (error) {
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }

  async createCodingQuestion(
    createCodingQuestionDto: any,
    orgId: number,
  ): Promise<any> {
    const { testCases, ...questionData } = createCodingQuestionDto;
    questionData['usage'] = 0;
    questionData['orgId'] = orgId;

    questionData.title =
      questionData.title?.charAt(0).toUpperCase() +
      questionData.title?.slice(1);

    try {
      const question: any = await db
        .insert(zuvyCodingQuestions)
        .values(questionData)
        .returning();
      // Inline tests are optional: a question's tests may all be uploaded as
      // files afterwards (an upload session declares the parameters).
      const testCaseAndExpectedOutput = [];
      for (let i = 0; i < (testCases ?? []).length; i++) {
        testCaseAndExpectedOutput.push({
          questionId: question[0].id,
          inputs: testCases[i].inputs,
          expectedOutput: testCases[i].expectedOutput,
        });
      }
      const TestCases =
        testCaseAndExpectedOutput.length > 0
          ? await db
              .insert(zuvyTestCases)
              .values(testCaseAndExpectedOutput)
              .returning()
          : [];
      // return [null,{...question[0], TestCases}];
      return [
        null,
        {
          message: 'Coding question created successfully',
          data: { ...question[0], TestCases },
          statusCode: STATUS_CODES.CREATED,
        },
      ];
    } catch (error) {
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }

  async updateCodingQuestion(
    id: number,
    updateCodingQuestionDto: any,
    orgId: number,
  ): Promise<any> {
    let { testCases, ...questionData } = updateCodingQuestionDto;
    try {
      const beforeRows = await db
        .select()
        .from(zuvyCodingQuestions)
        .where(
          and(
            eq(zuvyCodingQuestions.id, id),
            eq(zuvyCodingQuestions.orgId, orgId),
          ),
        )
        .limit(1);
      const before = beforeRows[0] || null;

      if (!before) {
        return [
          {
            message: 'Coding question not found or unauthorized',
            statusCode: STATUS_CODES.NOT_FOUND,
          },
        ];
      }

      // testCases left out: the inline tests stay as they are. Sent: they
      // replace the inline tests; at least 2, unless the question has uploaded
      // tests (then any number, even none).
      const changesInlineTests = testCases !== undefined;
      if (
        changesInlineTests &&
        (!Array.isArray(testCases) ||
          (testCases.length < 2 && !before.activeTestSetId))
      ) {
        return [
          {
            message:
              'Test case should be minimum 2 (or upload the test cases as files)',
            statusCode: STATUS_CODES.BAD_REQUEST,
          },
        ];
      }

      const result = await db.transaction(async (tx) => {
        const question = await tx
          .update(zuvyCodingQuestions)
          .set(questionData)
          .where(
            and(
              eq(zuvyCodingQuestions.id, id),
              eq(zuvyCodingQuestions.orgId, orgId),
            ),
          )
          .returning();
        if (!changesInlineTests) {
          return { question, testCases: undefined };
        }

        let missingIdElements = testCases.filter(
          (element) => !element.hasOwnProperty('id'),
        );
        const existingTestCases = testCases.filter((element) =>
          element.hasOwnProperty('id'),
        );
        missingIdElements = missingIdElements.map((element) => ({
          ...element,
          questionId: id,
        }));

        const existingIds = existingTestCases.map((tc) => tc.id);
        if (existingIds.length > 0) {
          await tx
            .delete(zuvyTestCases)
            .where(
              sql`${zuvyTestCases.questionId} = ${id} AND ${notInArray(
                zuvyTestCases.id,
                existingIds,
              )}`,
            );
        } else {
          await tx
            .delete(zuvyTestCases)
            .where(eq(zuvyTestCases.questionId, id));
        }

        const newAddedTestCases: any[] =
          missingIdElements.length > 0
            ? await tx
                .insert(zuvyTestCases)
                .values(missingIdElements)
                .returning()
            : [];

        const [updateErr] = await this.updateTestCaseAndExpectedOutput(
          existingTestCases,
          tx,
        );
        if (updateErr) {
          throw new Error(updateErr.message);
        }
        // Uploaded tests were cleaned with the current parameters: refuse a
        // change to them (rolls the whole update back).
        await this.testFiles.assertSignatureKept(id, tx);

        return {
          question,
          testCases: [...existingTestCases, ...newAddedTestCases],
        };
      });

      return [
        null,
        {
          message: 'Coding question updated successfully',
          data: result,
          before,
          statusCode: STATUS_CODES.OK,
        },
      ];
    } catch (error) {
      if (error instanceof TestFileError) {
        return [{ message: error.message, statusCode: STATUS_CODES.CONFLICT }];
      }
      Logger.error(JSON.stringify(error));
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }

  async deleteCodingQuestion(id: number, orgId: number): Promise<any> {
    try {
      const existingSubmissions = await db
        .select({ id: zuvyPracticeCode.id })
        .from(zuvyPracticeCode)
        .where(eq(zuvyPracticeCode.questionId, id))
        .limit(1);

      if (existingSubmissions.length > 0) {
        return [
          {
            message:
              'Cannot delete coding question with existing student submissions',
            statusCode: STATUS_CODES.BAD_REQUEST,
          },
        ];
      }

      const data = await db
        .delete(zuvyCodingQuestions)
        .where(
          and(
            eq(zuvyCodingQuestions.id, id),
            eq(zuvyCodingQuestions.orgId, orgId),
          ),
        )
        .returning();
      if (data.length === 0) {
        return [{ message: 'Not found', statusCode: STATUS_CODES.NOT_FOUND }];
      }
      return [
        null,
        {
          message: 'Coding question deleted successfully',
          statusCode: STATUS_CODES.OK,
          questionTitle: data[0]?.title,
        },
      ];
    } catch (error) {
      Logger.error(JSON.stringify(error));
      if (error?.code === '23503') {
        return [
          {
            message:
              'Cannot delete coding question because it is referenced by other records',
            statusCode: STATUS_CODES.BAD_REQUEST,
          },
        ];
      }
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }

  async getCodingQuestion(
    id: number,
    orgId?: number,
    withTemplate: boolean = true,
  ): Promise<any> {
    try {
      const question: any = await db.query.zuvyCodingQuestions.findMany({
        where: (zuvyCodingQuestions, { and, eq }) => {
          const conditions = [eq(zuvyCodingQuestions.id, id)];
          if (orgId) {
            conditions.push(eq(zuvyCodingQuestions.orgId, orgId));
          }
          return and(...conditions);
        },
        columns: {
          id: true,
          title: true,
          description: true,
          difficulty: true,
          constraints: true,
          content: true,
          tagId: true,
          createdAt: true,
          activeTestSetId: true,
        },
        with: {
          testCases: {
            columns: {
              id: true,
              inputs: true,
              expectedOutput: true,
            },
            orderBy: (testCase, { asc }) => asc(testCase.id),
          },
        },
      });

      if (question.length === 0) {
        return [{ message: 'Not found', statusCode: STATUS_CODES.NOT_FOUND }];
      }

      if (withTemplate) {
        const activeTestSetId = question[0].activeTestSetId;
        // Uploaded tests with decimals make the C++ starter code use double.
        const hints = await this.testFiles.numericHints(activeTestSetId);
        // The starter code follows the first inline test; a question whose
        // tests are all uploaded follows the signature declared for them.
        let parameters = null;
        let returnType = null;
        let samples = [];
        if (question[0].testCases.length > 0) {
          parameters = question[0].testCases[0].inputs;
          returnType = question[0].testCases[0].expectedOutput?.parameterType;
          samples = [...question[0].testCases, ...hintSamples(hints)];
        } else if (activeTestSetId) {
          const set = await this.testFiles.testSet(activeTestSetId);
          parameters = templateParameters(set.signature);
          returnType = set.signature.output;
          samples = hintSamples(hints);
        }
        if (parameters) {
          const [errorGenerateTemplate, templates] = await generateTemplates(
            question[0].title,
            parameters,
            returnType,
            samples,
          );
          if (errorGenerateTemplate) {
            return [errorGenerateTemplate];
          }
          question[0]['templates'] = templates;
        } else {
          question[0]['templates'] = null; // no tests yet
        }
        // Uploaded tests are hidden: only their number is shown.
        const counts = await this.testFiles.hiddenTestCounts([question[0].id]);
        question[0]['hiddenTestCount'] = counts.get(question[0].id) ?? 0;
        // Load the uploaded tests into this server's memory now, so the
        // student's first Run doesn't wait for S3.
        void this.testFiles.prefetch(activeTestSetId);
      }
      return [
        null,
        {
          message: 'Coding question fetched successfully',
          data: question[0],
          statusCode: STATUS_CODES.OK,
        },
      ];
    } catch (error) {
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }
  // i want to update the test case and expected output for the coding question
  async updateTestCaseAndExpectedOutput(
    testcases: any,
    tx?: any,
  ): Promise<any> {
    try {
      const dbClient = tx || db;
      for (const testCase of testcases) {
        const { inputs, expectedOutput } = testCase;
        await dbClient
          .update(zuvyTestCases)
          .set({ inputs, expectedOutput })
          .where(sql`${zuvyTestCases.id} = ${testCase.id}`);
      }
      return [
        null,
        {
          message: 'Test case and expected output updated successfully',
          statusCode: STATUS_CODES.OK,
        },
      ];
    } catch (error) {
      Logger.error(JSON.stringify(error));
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }

  async deleteCodingTestcase(id: number): Promise<any> {
    try {
      const existingTestCase = await db
        .select()
        .from(zuvyTestCases)
        .where(eq(zuvyTestCases.id, id))
        .limit(1);

      if (!existingTestCase || existingTestCase.length === 0) {
        return [{ message: 'Not found', statusCode: STATUS_CODES.NOT_FOUND }];
      }

      const questionId = existingTestCase[0].questionId;
      const countResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(zuvyTestCases)
        .where(eq(zuvyTestCases.questionId, questionId));

      const totalTestCases = Number(countResult[0]?.count || 0);
      const [questionRow] = await db
        .select({ activeTestSetId: zuvyCodingQuestions.activeTestSetId })
        .from(zuvyCodingQuestions)
        .where(eq(zuvyCodingQuestions.id, questionId))
        .limit(1);
      // At least 2 inline tests, unless the question has uploaded tests.
      if (totalTestCases <= 2 && !questionRow?.activeTestSetId) {
        return [
          {
            message: 'Test case should be minimum 2, cannot delete further',
            statusCode: STATUS_CODES.BAD_REQUEST,
          },
        ];
      }
      // Deleting the first test must not change the parameters uploaded tests rely on.
      try {
        await this.testFiles.assertSignatureKept(questionId, undefined, id);
      } catch (signatureError) {
        if (signatureError instanceof TestFileError) {
          return [
            {
              message: signatureError.message,
              statusCode: STATUS_CODES.CONFLICT,
            },
          ];
        }
        throw signatureError;
      }

      let data = await db
        .delete(zuvyTestCases)
        .where(sql`${zuvyTestCases.id} = ${id}`)
        .returning();
      if (data.length === 0) {
        return [{ message: 'Not found', statusCode: STATUS_CODES.NOT_FOUND }];
      }
      return [
        null,
        {
          message: 'Test case deleted successfully',
          statusCode: STATUS_CODES.OK,
        },
      ];
    } catch (error) {
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }

  async addTestCase(questionId, updateTestCaseDto): Promise<any> {
    try {
      const { inputs, expectedOutput } = updateTestCaseDto;
      let insertTestcase: any = { questionId, inputs, expectedOutput };
      const testCase = await db.transaction(async (tx) => {
        const rows = await tx
          .insert(zuvyTestCases)
          .values(insertTestcase)
          .returning();
        // The first inline test of a question with uploaded tests must use
        // the same parameters (rolls the insert back otherwise).
        await this.testFiles.assertSignatureKept(questionId, tx);
        return rows;
      });
      return [
        null,
        {
          message: 'added the test case',
          data: testCase[0],
          statusCode: STATUS_CODES.CREATED,
        },
      ];
    } catch (error) {
      if (error instanceof TestFileError) {
        return [{ message: error.message, statusCode: STATUS_CODES.CONFLICT }];
      }
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }

  // getTestcasesSubmissionBySubmissionId
  async getTestcasesSubmissionBySubmissionId(
    submissionId: number,
    user: any,
  ): Promise<any> {
    try {
      const userRoles: string[] = Array.isArray(user?.roles) ? user.roles : [];
      const isSuperAdmin = userRoles.includes('super_admin');
      const isInstructorOrAdmin =
        userRoles.includes('admin') ||
        userRoles.includes('instructor') ||
        userRoles.includes('ops');

      const submission = await db.query.zuvyPracticeCode.findMany({
        where: (zuvyPracticeCode, { sql }) =>
          sql`${zuvyPracticeCode.id} = ${submissionId}`,
        columns: {
          id: true,
          userId: true,
          status: true,
          action: true,
          questionId: true,
          submissionId: true,
          codingOutsourseId: true,
          createdAt: true,
          programLangId: true,
          sourceCode: true,
        },
        with: {
          questionDetail: {
            columns: {
              id: true,
              orgId: true,
              title: true,
              description: true,
              difficulty: true,
            },
            with: {
              testCases: {
                columns: {
                  id: true,
                  inputs: true,
                  expectedOutput: true,
                },
              },
            },
          },
          TestCasesSubmission: true,
        },
      });
      if (submission.length === 0) {
        return [
          {
            message: 'No submission available for the given submissionId',
            statusCode: STATUS_CODES.NOT_FOUND,
          },
        ];
      }

      const sub = submission[0];
      const isOwner = Number(user?.id) === Number(sub.userId);

      if (!isOwner && !isSuperAdmin) {
        if (!isInstructorOrAdmin) {
          return [
            {
              message: 'You are not authorized to view this submission',
              statusCode: STATUS_CODES.FORBIDDEN,
            },
          ];
        }

        if (
          user?.orgId &&
          sub.questionDetail?.orgId &&
          Number(user.orgId) !== Number(sub.questionDetail.orgId)
        ) {
          return [
            {
              message:
                'You are not authorized to view submissions from another organization',
              statusCode: STATUS_CODES.FORBIDDEN,
            },
          ];
        }
      }

      const data = {
        ...sub,
        TestCasesSubmission: sub.TestCasesSubmission?.map((row) =>
          row.testSetId ? { ...row, hidden: true } : row,
        ),
      };
      return [
        null,
        {
          message: 'All submission by submission id',
          data,
          statusCode: STATUS_CODES.OK,
        },
      ];
    } catch (error) {
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }

  async getSubmissionsId(questionId: number, user: any): Promise<any> {
    try {
      const userRoles: string[] = Array.isArray(user?.roles) ? user.roles : [];
      const isSuperAdmin = userRoles.includes('super_admin');
      const isInstructorOrAdmin =
        userRoles.includes('admin') ||
        userRoles.includes('instructor') ||
        userRoles.includes('ops');

      const question = await db.query.zuvyCodingQuestions.findFirst({
        where: (zuvyCodingQuestions, { eq }) =>
          eq(zuvyCodingQuestions.id, questionId),
        columns: {
          id: true,
          orgId: true,
        },
      });

      if (!question) {
        return [
          {
            message: 'Question not found',
            statusCode: STATUS_CODES.NOT_FOUND,
          },
        ];
      }

      if (isInstructorOrAdmin && !isSuperAdmin) {
        if (
          user?.orgId &&
          question.orgId &&
          Number(user.orgId) !== Number(question.orgId)
        ) {
          return [
            {
              message:
                'You are not authorized to view submissions for this question',
              statusCode: STATUS_CODES.FORBIDDEN,
            },
          ];
        }
      }

      const isPrivileged = isSuperAdmin || isInstructorOrAdmin;
      const whereCondition = isPrivileged
        ? sql`${zuvyPracticeCode.questionId} = ${questionId} AND ${zuvyPracticeCode.action} = ${SUBMIT}`
        : sql`${zuvyPracticeCode.questionId} = ${questionId} AND ${zuvyPracticeCode.action} = ${SUBMIT} AND ${zuvyPracticeCode.userId} = ${user?.id}`;

      const submissions = await db.query.zuvyPracticeCode.findMany({
        where: () => whereCondition,
        columns: {
          id: true,
          status: true,
          action: true,
          questionId: true,
          submissionId: true,
          codingOutsourseId: true,
          chapterId: true,
          createdAt: true,
          programLangId: true,
          sourceCode: true,
        },
        with: {
          questionDetail: true,
        },
      });
      if (submissions.length === 0) {
        return [
          {
            message: 'No submission available for the given questionId',
            statusCode: STATUS_CODES.NOT_FOUND,
          },
        ];
      }
      return [
        null,
        {
          message: 'All submission by question id',
          data: submissions,
          statusCode: STATUS_CODES.OK,
        },
      ];
    } catch (error) {
      return [{ message: error.message, statusCode: STATUS_CODES.BAD_REQUEST }];
    }
  }
}
