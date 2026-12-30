import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  ValidationPipe,
  UsePipes,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
  Headers,
  Logger,
} from '@nestjs/common';
import { CodingPlatformService } from './codingPlatform.service';
import {
  ApiTags,
  ApiOperation,
  ApiQuery,
  ApiBearerAuth,
  ApiConsumes,
  ApiHeader,
} from '@nestjs/swagger';
import {
  SubmitCodeDto,
  CreateProblemDto,
  updateProblemDto,
  TestCaseDto,
  CreateTestUploadDto,
  CommitTestUploadDto,
  RemoveInputsDto,
} from './dto/codingPlatform.dto';
import { TestFilesService } from './test-files/test-files.service';
import { errorBody, TestFileError } from './test-files/test-files.errors';
import { ErrorResponse, SuccessResponse } from 'src/errorHandler/handler';
import { STATUS_CODES } from 'src/helpers/index';
import { RolesGuard } from 'src/guards/roles.guard';
import { Roles } from 'src/decorators/roles.decorator';
import { Response } from 'express';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { TrackAction } from 'src/trackinglog/decorators/track-action.decorator';
import { TrackActionInterceptor } from 'src/trackinglog/interceptors/track-action.interceptor';

@Controller('codingPlatform')
@ApiTags('codingPlatform')
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
  }),
)
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('JWT-auth')
@UseInterceptors(TrackActionInterceptor)
export class CodingPlatformController {
  constructor(
    private codingPlatformService: CodingPlatformService,
    private testFilesService: TestFilesService,
  ) {}

  /** Sends a test-files result, or its error with errorCode/details. */
  private async sendTestFiles(
    res: Response,
    code: number,
    message: string,
    run: () => Promise<any>,
  ) {
    try {
      const data = await run();
      return new SuccessResponse(message, code, data).send(res);
    } catch (error) {
      if (error instanceof TestFileError) {
        return res.status(error.status).json(errorBody(error));
      }
      Logger.error(`test files: ${error?.stack ?? error}`);
      return ErrorResponse.BadRequestException(
        'Something went wrong while handling the test files; try again',
        STATUS_CODES.INTERNAL_SERVER_ERROR,
      ).send(res);
    }
  }

  @Post('/practicecode/questionId/:questionId')
  @ApiOperation({ summary: 'Submiting the coding question' })
  @ApiBearerAuth('JWT-auth')
  @ApiQuery({
    name: 'submissionId',
    required: false,
    type: Number,
    description:
      'if you give the submissionId it for assessment code submission',
  })
  @ApiQuery({
    name: 'codingOutsourseId',
    required: false,
    type: Number,
    description:
      'if you give the codingOutsourseId it for assessment code submission',
  })
  @ApiQuery({
    name: 'chapter_id',
    required: false,
    type: Number,
    description: 'chapter_id for tracking which chapter this code belongs to',
  })
  async submitCode(
    @Param('questionId') questionId: number,
    @Body() sourceCode: SubmitCodeDto,
    @Query('action') action: string,
    @Query('submissionId') submissionId: number,
    @Query('codingOutsourseId') codingOutsourseId: number,
    @Query('chapter_id') chapterId: number,
    @Req() req,
    @Res() res: Response,
  ) {
    try {
      let [err, success] = await this.codingPlatformService.submitPracticeCode(
        questionId,
        sourceCode,
        action,
        req.user[0].id,
        submissionId,
        codingOutsourseId,
        chapterId,
      );
      if (err) {
        return ErrorResponse.BadRequestException(err.message).send(res);
      }
      return new SuccessResponse(
        success.message,
        success.statusCode,
        success.data,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @Get('/submissions/questionId/:questionId')
  @ApiOperation({ summary: 'Get the question AND submissions by question id ' })
  @ApiBearerAuth('JWT-auth')
  @ApiQuery({
    name: 'assessmentSubmissionId',
    required: false,
    type: Number,
    description:
      'if you give the assessmentSubmissionId it for assessment code submission ',
  })
  @ApiQuery({
    name: 'codingOutsourseId',
    required: false,
    type: Number,
    description:
      'if you give the codingOutsourseId it for assessment code submission ',
  })
  @ApiQuery({
    name: 'studentId',
    required: false,
    type: Number,
    description: 'studentId',
  })
  @ApiQuery({
    name: 'chapter_id',
    required: false,
    type: Number,
    description: 'Filter submissions by chapter_id',
  })
  async getPracticeCodeById(
    @Param('questionId') questionId: number,
    @Req() req,
    @Query('assessmentSubmissionId') submissionId: number,
    @Query('studentId') studentId: number,
    @Query('codingOutsourseId') codingOutsourseId: number,
    @Query('chapter_id') chapterId: number,
    @Res() res: Response,
  ) {
    try {
      let student_id;
      if (!isNaN(studentId)) {
        student_id = studentId;
      } else {
        student_id = req.user[0].id;
      }
      let [err, success] = await this.codingPlatformService.getPracticeCode(
        questionId,
        student_id,
        submissionId,
        codingOutsourseId,
        chapterId,
      );
      if (err) {
        return ErrorResponse.BadRequestException(
          err.message,
          err.statusCode,
        ).send(res);
      }
      return new SuccessResponse(
        success.message,
        success.statusCode,
        success.data,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @Post('/:orgId/create-question')
  @ApiOperation({ summary: 'Create coding question with test cases' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'create_codingquestion',
    resourceType: 'codingQuestion',
    displayType: 'a coding problem',
    permissionName: 'createCodingQuestion',
    getResourceName: (_result, params) => {
      const title = params?.title || 'Coding Question';
      const difficulty = params?.difficulty || '';
      return difficulty
        ? `${title} with difficulty level ${difficulty}`
        : title;
    },
  })
  async createCodingQuestion(
    @Param('orgId') orgId: number,
    @Body() createCodingQuestionDto: CreateProblemDto,
    @Res() res: Response,
  ): Promise<any> {
    try {
      const [err, success] =
        await this.codingPlatformService.createCodingQuestion(
          createCodingQuestionDto,
          orgId,
        );
      if (err) {
        return ErrorResponse.BadRequestException(err.message).send(res);
      }
      return new SuccessResponse(
        success.message,
        success.statusCode,
        success.data,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @Put('/:orgId/update-question/:id')
  @ApiOperation({ summary: 'Update coding question' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_codingquestion',
    resourceType: 'codingQuestion',
    displayType: 'a coding problem',
    permissionName: 'editCodingQuestion',
    getResourceName: (result, params) =>
      result?.data?.title ||
      result?.data?.name ||
      params?.title ||
      (params?.id ? `Question #${params.id}` : 'Coding Question'),
  })
  async updateCodingQuestion(
    @Param('orgId') orgId: number,
    @Param('id') id: number,
    @Body() updateCodingQuestionDto: updateProblemDto,
    @Res() res: Response,
  ) {
    try {
      const [err, success] =
        await this.codingPlatformService.updateCodingQuestion(
          id,
          updateCodingQuestionDto,
          orgId,
        );
      if (err) {
        // 409: the change would break the question's uploaded tests.
        return ErrorResponse.BadRequestException(
          err.message,
          err.statusCode === STATUS_CODES.CONFLICT ? err.statusCode : undefined,
        ).send(res);
      }
      return new SuccessResponse(
        success.message,
        success.statusCode,
        success.data,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @Delete('/:orgId/delete-question/:id')
  @ApiOperation({ summary: 'Delete coding question' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'delete_codingquestion',
    resourceType: 'codingQuestion',
    displayType: 'a coding problem',
    permissionName: 'deleteCodingQuestion',
    getResourceName: (result, params) =>
      result?.data?.title ||
      result?.data?.name ||
      params?.questionTitle ||
      (params?.id ? `Question #${params.id}` : 'Coding Question'),
  })
  async deleteCodingQuestion(
    @Param('orgId') orgId: number,
    @Param('id') id: number,
    @Req() req,
    @Res() res: Response,
  ): Promise<any> {
    try {
      const [err, success] =
        await this.codingPlatformService.deleteCodingQuestion(id, orgId);
      if (err) {
        return ErrorResponse.BadRequestException(err.message).send(res);
      }
      req['trackingData'] = { questionTitle: success?.questionTitle };
      return new SuccessResponse(
        success.message,
        success.statusCode,
        success,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @Delete('delete-testcase/:id')
  @ApiOperation({ summary: 'Delete coding Testcase' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'delete_testcase',
    resourceType: 'codingQuestion',
    permissionName: 'deleteCodingQuestion',
    getResourceName: (result) => result?.data?.title || 'Test Case',
  })
  async deleteCodingTestcase(
    @Param('id') id: number,
    @Res() res: Response,
  ): Promise<any> {
    try {
      const [err, success] =
        await this.codingPlatformService.deleteCodingTestcase(id);
      if (err) {
        // 409: deleting it would break the question's uploaded tests.
        return ErrorResponse.BadRequestException(
          err.message,
          err.statusCode === STATUS_CODES.CONFLICT ? err.statusCode : undefined,
        ).send(res);
      }
      return new SuccessResponse(
        success.message,
        success.statusCode,
        success,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @Get('/:orgId/get-coding-question/:id')
  @ApiOperation({ summary: 'Get coding question' })
  @ApiBearerAuth('JWT-auth')
  async getCodingQuestion(
    @Param('orgId') orgId: number,
    @Param('id') id: number,
    @Res() res: Response,
  ): Promise<any> {
    try {
      const [err, success] = await this.codingPlatformService.getCodingQuestion(
        id,
        orgId,
      );
      if (err) {
        return ErrorResponse.BadRequestException(err.message).send(res);
      }
      return new SuccessResponse(
        success.message,
        success.statusCode,
        success.data,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @Post('add-test-case/:question_id')
  @ApiOperation({ summary: 'Add test case to coding question' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'create_testcase',
    resourceType: 'codingQuestion',
    permissionName: 'editCodingQuestion',
    getResourceName: (result) => result?.data?.title || 'Test Case',
  })
  async addTestCase(
    @Param('question_id') question_id: number,
    @Body() updateTestCaseDto: TestCaseDto,
    @Res() res: Response,
  ): Promise<any> {
    try {
      const [err, success] = await this.codingPlatformService.addTestCase(
        question_id,
        updateTestCaseDto,
      );
      if (err) {
        // 409: its parameters differ from the question's uploaded tests.
        return ErrorResponse.BadRequestException(
          err.message,
          err.statusCode === STATUS_CODES.CONFLICT ? err.statusCode : undefined,
        ).send(res);
      }
      return new SuccessResponse(
        success.message,
        success.statusCode,
        success.data,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  // get submission test cases id
  @Get('submissions/:questionId')
  @ApiOperation({ summary: 'Get all submissions of the question.' })
  @ApiBearerAuth('JWT-auth')
  async getSubmissionsId(
    @Param('questionId') questionId: number,
    @Res() res: Response,
  ): Promise<any> {
    try {
      const [err, success] =
        await this.codingPlatformService.getSubmissionsId(questionId);
      if (err) {
        return ErrorResponse.BadRequestException(err.message).send(res);
      }
      return new SuccessResponse(
        success.message,
        success.statusCode,
        success.data,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  // get api practice code id bye submission test cases id
  @Get('testcases/submission/:practiceSubmissionId')
  @ApiOperation({
    summary: 'Get practice code Test cases Submission By submission id',
  })
  @ApiBearerAuth('JWT-auth')
  async getPracticeCodeBySubmissionId(
    @Param('practiceSubmissionId') practiceSubmissionId: number,
    @Res() res: Response,
  ): Promise<any> {
    try {
      const [err, success] =
        await this.codingPlatformService.getTestcasesSubmissionBySubmissionId(
          practiceSubmissionId,
        );
      if (err) {
        return ErrorResponse.BadRequestException(err.message).send(res);
      }
      return new SuccessResponse(
        success.message,
        success.statusCode,
        success.data,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  // ---------------------------------------------------------------------
  // Uploaded (big, hidden) test files: each file is uploaded on its own into
  // an upload session, then a commit publishes the set as a new version.
  // docs/test-case-upload.md, "API contract".

  @Post('/:orgId/questions/:questionId/test-uploads')
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({
    summary:
      'Start an upload session: declare the parameter names and types, the output type and the number of tests',
  })
  @ApiBearerAuth('JWT-auth')
  async createTestUpload(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Body() body: CreateTestUploadDto,
    @Req() req,
    @Res() res: Response,
  ) {
    return this.sendTestFiles(
      res,
      STATUS_CODES.CREATED,
      'Upload session created',
      () =>
        this.testFilesService.createSession(
          orgId,
          questionId,
          req.user[0].id,
          body,
        ),
    );
  }

  @Put('/:orgId/questions/:questionId/test-uploads/:uploadId/files/:fileName')
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({
    summary:
      'Upload one test file (01.in / 01.out) as raw bytes, ideally gzipped (Content-Encoding: gzip)',
  })
  @ApiConsumes('application/octet-stream')
  @ApiHeader({
    name: 'X-Content-SHA256',
    required: false,
    description: 'Hex SHA-256 of the original file before compression',
  })
  @ApiBearerAuth('JWT-auth')
  async uploadTestFile(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Param('uploadId') uploadId: string,
    @Param('fileName') fileName: string,
    @Headers('x-content-sha256') checksum: string,
    @Req() req,
    @Res() res: Response,
  ) {
    return this.sendTestFiles(res, STATUS_CODES.OK, 'File uploaded', () =>
      this.testFilesService.uploadFile(
        orgId,
        questionId,
        uploadId,
        fileName,
        req.body,
        checksum,
      ),
    );
  }

  @Delete(
    '/:orgId/questions/:questionId/test-uploads/:uploadId/files/:fileName',
  )
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({ summary: 'Remove one file from an upload session' })
  @ApiBearerAuth('JWT-auth')
  async deleteTestFile(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Param('uploadId') uploadId: string,
    @Param('fileName') fileName: string,
    @Res() res: Response,
  ) {
    return this.sendTestFiles(res, STATUS_CODES.OK, 'File removed', () =>
      this.testFilesService.deleteFile(orgId, questionId, uploadId, fileName),
    );
  }

  @Get('/:orgId/questions/:questionId/test-uploads/:uploadId')
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({ summary: 'Read an upload session (to resume it)' })
  @ApiBearerAuth('JWT-auth')
  async getTestUpload(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Param('uploadId') uploadId: string,
    @Res() res: Response,
  ) {
    return this.sendTestFiles(res, STATUS_CODES.OK, 'Upload session', () =>
      this.testFilesService.getSession(orgId, questionId, uploadId),
    );
  }

  @Post('/:orgId/questions/:questionId/test-uploads/:uploadId/commit')
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({
    summary: 'Check the uploaded files and publish them as a new version',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_codingquestion',
    resourceType: 'codingQuestion',
    displayType: 'a coding problem',
    permissionName: 'editCodingQuestion',
    getResourceName: (_result, params) =>
      params?.questionId
        ? `uploaded tests of question #${params.questionId}`
        : 'uploaded tests',
  })
  async commitTestUpload(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Param('uploadId') uploadId: string,
    @Body() body: CommitTestUploadDto,
    @Req() req,
    @Res() res: Response,
  ) {
    try {
      const { created, result } = await this.testFilesService.commit(
        orgId,
        questionId,
        uploadId,
        req.user[0].id,
        body,
      );
      return new SuccessResponse(
        created ? 'Tests published' : 'Tests were already published',
        created ? STATUS_CODES.CREATED : STATUS_CODES.OK,
        result,
      ).send(res);
    } catch (error) {
      return this.sendTestFiles(res, STATUS_CODES.OK, '', () =>
        Promise.reject(error),
      );
    }
  }

  @Get('/:orgId/questions/:questionId/test-sets/active')
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({
    summary: "The question's published uploaded tests (names, sizes, previews)",
  })
  @ApiBearerAuth('JWT-auth')
  async getActiveTestSet(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Res() res: Response,
  ) {
    return this.sendTestFiles(res, STATUS_CODES.OK, 'Active test set', () =>
      this.testFilesService.activeSet(orgId, questionId),
    );
  }

  @Get('/:orgId/questions/:questionId/test-uploads')
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({
    summary:
      "The question's open upload session, to resume it after a closed tab (null if none)",
  })
  @ApiBearerAuth('JWT-auth')
  async getOpenTestUpload(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Res() res: Response,
  ) {
    return this.sendTestFiles(res, STATUS_CODES.OK, 'Open upload session', () =>
      this.testFilesService.openSession(orgId, questionId),
    );
  }

  @Delete('/:orgId/questions/:questionId/test-uploads/:uploadId')
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({
    summary:
      'Abandon an open upload session: what was staged is discarded, the published tests are untouched',
  })
  @ApiBearerAuth('JWT-auth')
  async abandonTestUpload(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Param('uploadId') uploadId: string,
    @Res() res: Response,
  ) {
    return this.sendTestFiles(res, STATUS_CODES.OK, 'Upload abandoned', () =>
      this.testFilesService.abandonSession(orgId, questionId, uploadId),
    );
  }

  @Get('/:orgId/questions/:questionId/test-uploads/:uploadId/files/:fileName')
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({
    summary: 'The full text of one file staged in an upload session',
  })
  @ApiBearerAuth('JWT-auth')
  async getStagedTestFile(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Param('uploadId') uploadId: string,
    @Param('fileName') fileName: string,
    @Res() res: Response,
  ) {
    return this.sendTestFiles(res, STATUS_CODES.OK, 'Test file', () =>
      this.testFilesService.sessionFile(orgId, questionId, uploadId, fileName),
    );
  }

  @Get('/:orgId/questions/:questionId/test-sets/active/files/:fileName')
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({
    summary:
      'The full text of one file of the published tests (01.in / 01.out), to edit a test case',
  })
  @ApiBearerAuth('JWT-auth')
  async getActiveTestFile(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Param('fileName') fileName: string,
    @Res() res: Response,
  ) {
    return this.sendTestFiles(res, STATUS_CODES.OK, 'Test file', () =>
      this.testFilesService.activeFile(orgId, questionId, fileName),
    );
  }

  @Delete('/:orgId/questions/:questionId/test-sets/active/tests/:testName')
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({
    summary:
      'Delete one published test case; the ones after it move up one number',
  })
  @ApiQuery({
    name: 'baseVersion',
    required: false,
    type: Number,
    description: 'The version the admin is looking at',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_codingquestion',
    resourceType: 'codingQuestion',
    displayType: 'a coding problem',
    permissionName: 'editCodingQuestion',
    getResourceName: (_result, params) =>
      params?.questionId
        ? `uploaded tests of question #${params.questionId}`
        : 'uploaded tests',
  })
  async deleteActiveTest(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Param('testName') testName: string,
    @Query('baseVersion') baseVersion: string,
    @Req() req,
    @Res() res: Response,
  ) {
    return this.sendTestFiles(res, STATUS_CODES.OK, 'Test case deleted', () =>
      this.testFilesService.deleteTest(
        orgId,
        questionId,
        req.user[0].id,
        testName,
        baseVersion === undefined || baseVersion === ''
          ? undefined
          : Number(baseVersion),
      ),
    );
  }

  @Post('/:orgId/questions/:questionId/test-sets/active/remove-inputs')
  @UseGuards(RolesGuard)
  @Roles('admin', 'instructor', 'ops')
  @ApiOperation({
    summary:
      'Remove inputs from every published test case in one step (no type changes)',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_codingquestion',
    resourceType: 'codingQuestion',
    displayType: 'a coding problem',
    permissionName: 'editCodingQuestion',
    getResourceName: (_result, params) =>
      params?.questionId
        ? `uploaded tests of question #${params.questionId}`
        : 'uploaded tests',
  })
  async removeTestInputs(
    @Param('orgId') orgId: number,
    @Param('questionId') questionId: number,
    @Body() body: RemoveInputsDto,
    @Req() req,
    @Res() res: Response,
  ) {
    return this.sendTestFiles(res, STATUS_CODES.OK, 'Inputs removed', () =>
      this.testFilesService.removeInputs(
        orgId,
        questionId,
        req.user[0].id,
        body,
      ),
    );
  }
}
