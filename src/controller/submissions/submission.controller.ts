import {
  Controller,
  Get,
  Post,
  Put,
  Patch,
  Delete,
  Body,
  Param,
  ValidationPipe,
  UsePipes,
  Optional,
  Query,
  BadRequestException,
  ForbiddenException,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { SubmissionService } from './submission.service';
import {
  ApiTags,
  ApiBody,
  ApiOperation,
  ApiCookieAuth,
  ApiQuery,
} from '@nestjs/swagger';
import { ApiBearerAuth } from '@nestjs/swagger';
import { helperVariable } from 'src/constants/helper';
import {
  InstructorFeedbackDto,
  PatchOpenendedQuestionDto,
  CreateOpenendedQuestionDto,
  SubmissionassessmentDto,
  StartAssessmentDto,
  OpenEndedQuestionSubmissionDtoList,
  QuizSubmissionDtoList,
  PropertingPutBody,
} from './dto/submission.dto';
import { ErrorResponse, SuccessResponse } from 'src/errorHandler/handler';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { PermissionsGuard } from 'src/rbac/guards/permissions.guard';
import { QuizChapterScopeGuard } from './quiz-chapter-scope.guard';

import { RequirePermissions } from 'src/rbac/decorators/require-permissions.decorator';
const QUIZ_SUBMISSION_VIEWER_ROLES = [
  helperVariable.admin,
  helperVariable.instructor,
  'ops',
  'super_admin',
];

@Controller('submission')
@ApiTags('submissions')
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
  }),
)
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('JWT-auth')
export class SubmissionController {
  constructor(private submissionService: SubmissionService) {}

  @RequirePermissions('viewSubmission')
  @UseGuards(PermissionsGuard)
  @Get('/submissionsOfPractiseProblems/:bootcampId')
  @ApiOperation({ summary: 'Get the submission by bootcampId' })
  @ApiQuery({
    name: 'searchPractiseProblem',
    required: false,
    type: String,
    description: 'Search by practise problem name',
  })
  @ApiQuery({
    name: 'searchStudent',
    required: false,
    type: String,
    description: 'Search by student name or email',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    description: 'Field to order by ( title)',
    enum: ['title'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    description: 'Order direction (asc/desc)',
    enum: ['asc', 'desc'],
  })
  async getChapterTracking(
    @Param('bootcampId') bootcampId: number,
    @Query('searchPractiseProblem') searchProblem: string,
    @Query('orderBy')
    orderBy?: 'title',
    @Query('orderDirection') orderDirection?: 'asc' | 'desc',
    @Query('searchStudent') searchStudent?: string,
    @Req() req?: any,
  ) {
    const roleName = req.user[0]?.roles;
    const orgId = req.user[0]?.orgId;
    const resData = await this.submissionService.getSubmissionOfPractiseProblem(
      roleName,
      bootcampId,
      searchProblem,
      orderBy,
      orderDirection,
      searchStudent,
      orgId,
    );
    return resData;
  }

  @Get('/practiseProblemStatus/:moduleId')
  @ApiOperation({ summary: 'Get the status of practise Problems' })
  @ApiQuery({
    name: 'bootcampId',
    required: true,
    type: Number,
    description: 'Bootcamp id',
  })
  @ApiQuery({
    name: 'chapterId',
    required: true,
    type: Number,
    description: 'chapter id',
  })
  @ApiQuery({
    name: 'questionId',
    required: false,
    type: Number,
    description: 'question Id',
  })
  @ApiQuery({
    name: 'batchId',
    required: false,
    type: Number,
    description: 'Batch id (optional)',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'limit (optional)',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'offset (optional)',
  })
  @ApiQuery({
    name: 'searchStudent',
    required: false,
    type: String,
    description: 'Search by name or email',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    description: 'Field to order by (submittedDate, percentage, name, email)',
    enum: ['submittedDate', 'percentage', 'name', 'email'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    description: 'Order direction (asc/desc)',
    enum: ['asc', 'desc'],
  })
  async getStatusOfPractiseProblem(
    @Param('moduleId') moduleId: number,
    @Query('bootcampId') bootcampId: number,
    @Query('chapterId') chapterId: number,
    @Query('questionId') questionId: number,
    @Query('batchId') batchId?: number,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('searchStudent') searchStudent?: string,
    @Query('orderBy') orderBy?: string,
    @Query('orderDirection') orderDirection?: string,
  ) {
    return this.submissionService.practiseProblemStatusOfStudents(
      questionId,
      chapterId,
      moduleId,
      batchId,
      bootcampId,
      limit,
      offset,
      searchStudent,
      orderBy,
      orderDirection,
    );
  }

  @Get('/assessmentInfoBy')
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    description: 'Field to order by (submittedDate, name, email)',
    enum: ['submittedDate', 'percentage', 'name', 'email'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    description: 'Order direction (asc/desc)',
    enum: ['asc', 'desc'],
  })
  async getAssessmentInfoBy(
    @Query('bootcampId') bootcampId: number,
    @Query('limit') limit: number,
    @Query('offset') offset: number,
    @Query('orderBy')
    orderBy?: 'submittedDate' | 'percentage' | 'name' | 'email',
    @Query('orderDirection') orderDirection?: 'asc' | 'desc',
  ) {
    return this.submissionService.getAssessmentInfoBy(
      bootcampId,
      limit,
      offset,
      orderBy as any,
      orderDirection as any,
    );
  }

  @Post('/openended/questions')
  async submissionOpenended(
    @Body() data: CreateOpenendedQuestionDto,
    @Req() req,
  ) {
    return this.submissionService.submissionOpenended(data, req.user[0].id);
  }

  @Patch('/openended/questions')
  async patchOpenendedQuestion(
    @Body() data: PatchOpenendedQuestionDto,
    @Query('id') id: number,
    @Req() req: any,
  ) {
    return this.submissionService.patchOpenendedQuestion(
      data,
      id,
      req.user[0].id,
    );
  }

  @RequirePermissions('editSubmission')
  @UseGuards(PermissionsGuard)
  @Post('/instructor/feedback')
  async instructorFeedback(
    @Body() data: InstructorFeedbackDto,
    @Req() req: any,
    @Query('id') id: number,
  ) {
    const roles = req.user[0]?.roles;
    if (
      !roles?.includes(helperVariable.instructor) &&
      !roles?.includes(helperVariable.admin)
    ) {
      throw new ForbiddenException(
        'You are not authorized to grade this submission',
      );
    }

    return this.submissionService.instructorFeedback(data, id);
  }

  @Get('/openended/questions')
  async getOpenendedQuestionSubmission(@Query('id') id: number) {
    return this.submissionService.getOpenendedQuestionSubmission(id);
  }

  @Patch('/assessment/submit')
  async assessmentSubmission(
    @Body() data: SubmissionassessmentDto,
    @Query('assessmentSubmissionId') assessmentSubmissionId: number,
    @Req() req,
    @Res() res,
  ) {
    try {
      let [err, success] = await this.submissionService.assessmentSubmission(
        data,
        assessmentSubmissionId,
        req.user[0].id,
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

  @RequirePermissions('viewSubmission')
  @UseGuards(PermissionsGuard)
  @Get('/submissionsOfProjects/:bootcampId')
  @ApiOperation({ summary: 'Get the submission of projects by bootcampId' })
  @ApiQuery({
    name: 'searchProject',
    required: false,
    type: String,
    description: 'Search by project name',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    description: 'Field to order by (title)',
    enum: ['title'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    description: 'Order direction (asc/desc)',
    enum: ['asc', 'desc'],
  })
  async getProjectSubmissions(
    @Param('bootcampId') bootcampId: number,
    @Query('searchProject') projectName: string,
    @Query('orderBy')
    orderBy?: 'title',
    @Query('orderDirection') orderDirection?: 'asc' | 'desc',
    @Req() req?: any,
  ) {
    const roleName = req.user[0]?.roles;
    const orgId = req.user[0]?.orgId;
    const resData = await this.submissionService.getAllProjectSubmissions(
      roleName,
      bootcampId,
      projectName,
      orderBy as any,
      orderDirection as any,
      undefined,
      undefined,
      orgId,
    );
    return resData;
  }

  @RequirePermissions('viewSubmission')
  @UseGuards(PermissionsGuard)
  @Get('/projects/students')
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
  })
  @ApiQuery({
    name: 'searchStudent',
    required: false,
    type: String,
    description: 'Search by name or email',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    description: 'Field to order by (submittedDate, name, email)',
    enum: ['submittedDate', 'name', 'email'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    description: 'Order direction (asc/desc)',
    enum: ['asc', 'desc'],
  })
  @ApiQuery({
    name: 'projectId',
    required: true,
    type: Number,
    description: 'Project Id',
  })
  @ApiQuery({
    name: 'bootcampId',
    required: true,
    type: Number,
    description: 'Bootcamp Id',
  })
  @ApiQuery({
    name: 'batchId',
    required: false,
    type: Number,
    description: 'Batch id (optional)',
  })
  async projectStudentsInfoBy(
    @Query('projectId') projectId: number,
    @Query('bootcampId') bootcampId: number,
    @Query('batchId') batchId?: number,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('searchStudent') searchStudent?: string,
    @Query('orderBy')
    orderBy?: 'submittedDate' | 'percentage' | 'name' | 'email',
    @Query('orderDirection') orderDirection?: 'asc' | 'desc',
  ) {
    return this.submissionService.getUserDetailsForProject(
      projectId,
      bootcampId,
      batchId,
      limit,
      offset,
      searchStudent,
      orderBy,
      orderDirection,
    );
  }

  @Get('/projectDetail/:userId')
  async projectStudentsDetails(
    @Query('projectId') projectId: number,
    @Query('bootcampId') bootcampId: number,
    @Param('userId') userId: number,
  ) {
    return this.submissionService.getProjectDetailsForAUser(
      projectId,
      userId,
      bootcampId,
    );
  }

  @Patch('/quiz/assessmentSubmissionId/:assessmentSubmissionId')
  async submitQuiz(
    @Body() QuizSubmission: QuizSubmissionDtoList,
    @Param('assessmentSubmissionId') assessmentSubmissionId: number,
    @Req() req: any,
    @Query('assessmentOutsourseId') assessmentOutsourseId?: number,
    @Res() res?: any,
  ) {
    try {
      let [err, success] = await this.submissionService.submitQuiz(
        QuizSubmission.quizSubmissionDto,
        req.user[0].id,
        assessmentSubmissionId,
        assessmentOutsourseId,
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

  @Patch('/openended/assessmentSubmissionId/:assessmentSubmissionId')
  async submitOpenended(
    @Body() OpenEndedQuestionSubmission: OpenEndedQuestionSubmissionDtoList,
    @Param('assessmentSubmissionId') assessmentSubmissionId: number,
    @Req() req,
  ) {
    return this.submissionService.submitOpenEndedQuestion(
      OpenEndedQuestionSubmission.openEndedQuestionSubmissionDto,
      req.user[0].id,
      assessmentSubmissionId,
    );
  }

  @RequirePermissions('viewSubmission')
  @UseGuards(PermissionsGuard)
  @Get('/submissionsOfForms/:bootcampId')
  @ApiOperation({ summary: 'Get the submission by bootcampId' })
  @ApiQuery({
    name: 'searchForm',
    required: false,
    type: String,
    description: 'Search by form name',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Number of items per page',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'Number of items to skip',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    description: 'Order by field (only title)',
    enum: ['title'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    description: 'Order direction (asc or desc)',
    enum: ['asc', 'desc'],
  })
  async getSubmissionOfForms(
    @Param('bootcampId') bootcampId: number,
    @Req() req,
    @Query('searchForm') searchForm?: string,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('orderBy') orderBy?: 'title',
    @Query('orderDirection') orderDirection?: 'asc' | 'desc',
  ) {
    try {
      const roleName = req.user[0]?.roles;
      const orgId = req.user[0]?.orgId;
      const resValue = await this.submissionService.getSubmissionOfForms(
        roleName,
        bootcampId,
        searchForm,
        limit,
        offset,
        orderBy,
        orderDirection,
        orgId,
      );

      return resValue;
    } catch (error) {
      return {
        status: 'error',
        code: 400,
        message: error.message,
      };
    }
  }

  @RequirePermissions('viewSubmission')
  @UseGuards(PermissionsGuard)
  @Get('/formsStatus/:bootcampId/:moduleId')
  @ApiOperation({ summary: 'Get the status of forms' })
  @ApiQuery({
    name: 'chapterId',
    required: true,
    type: Number,
    description: 'chapter id',
  })
  @ApiQuery({
    name: 'batchId',
    required: false,
    type: Number,
    description: 'Batch id (optional)',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'limit (optional)',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'offset (optional)',
  })
  @ApiQuery({
    name: 'searchStudent',
    type: String,
    required: false,
    description: 'Search by student name, email or Student ID',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    description: 'Field to order by (submittedDate, name, email)',
    enum: ['submittedDate', 'name', 'email'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    description: 'Order direction (asc/desc)',
    enum: ['asc', 'desc'],
  })
  async getStatusOfForms(
    @Param('bootcampId') bootcampId: number,
    @Param('moduleId') moduleId: number,
    @Query('chapterId') chapterId: number,
    @Query('batchId') batchId?: number,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('searchStudent') searchStudent?: string,
    @Query('orderBy') orderBy?: string,
    @Query('orderDirection') orderDirection?: string,
  ) {
    return this.submissionService.formsStatusOfStudents(
      bootcampId,
      chapterId,
      moduleId,
      batchId,
      limit,
      offset,
      searchStudent,
      orderBy,
      orderDirection,
    );
  }

  @Get('getFormDetailsById/:moduleId')
  @ApiOperation({ summary: 'get Form details by Id' })
  async getFormDetailsById(
    @Param('moduleId') moduleId: number,
    @Query('chapterId') chapterId: number,
    @Query('userId') userId: number,
  ) {
    const res = await this.submissionService.getFormDetailsById(
      moduleId,
      chapterId,
      userId,
    );
    return res;
  }

  @RequirePermissions('viewSubmission')
  @UseGuards(PermissionsGuard)
  @Get('/submissionsOfAssignment/:bootcampId')
  @ApiOperation({ summary: 'Get the submission of assignment by bootcampId' })
  @ApiQuery({
    name: 'searchAssignment',
    required: false,
    type: String,
    description: 'Search by assignment name',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    description: 'Field to order by (submittedDate, name, email)',
    enum: ['title'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    description: 'Order direction (asc/desc)',
    enum: ['asc', 'desc'],
  })
  async getAssignmentSubmission(
    @Param('bootcampId') bootcampId: number,
    @Query('searchAssignment') assignmentName: string,
    @Query('orderBy') orderBy: 'title',
    @Query('orderDirection') orderDirection: 'asc' | 'desc',
    @Res() res,
    @Req() req,
  ) {
    try {
      const roleName = req.user[0]?.roles;
      const orgId = req.user[0]?.orgId;
      let [err, success] =
        await this.submissionService.getSubmissionOfAssignment(
          roleName,
          bootcampId,
          assignmentName,
          orderBy,
          orderDirection,
          orgId,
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

  @Get('/assignmentStatus')
  @ApiOperation({ summary: 'Get the status of assignment' })
  @ApiQuery({
    name: 'chapterId',
    required: true,
    type: Number,
    description: 'chapter id',
  })
  @ApiQuery({
    name: 'batchId',
    required: false,
    type: Number,
    description: 'Batch id (optional)',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'limit (optional)',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'offset (optional)',
  })
  @ApiQuery({
    name: 'searchStudent',
    required: false,
    type: String,
    description: 'Search by name or email',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    description: 'Field to order by (submittedDate, name, email)',
    enum: ['submittedDate', 'name', 'email'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    description: 'Order direction (asc/desc)',
    enum: ['asc', 'desc'],
  })
  async getStatusOfAssignment(
    @Query('chapterId') chapterId: number,
    @Query('batchId') batchId?: number,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('searchStudent') searchStudent?: string,
    @Query('orderBy') orderBy?: string,
    @Query('orderDirection') orderDirection?: string,
    @Res() res?: any,
  ) {
    try {
      let [err, success] =
        await this.submissionService.assignmentStatusOfStudents(
          chapterId,
          batchId,
          limit,
          offset,
          searchStudent,
          orderBy,
          orderDirection,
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

  @Get('getAssignmentDetailForAUser')
  @ApiOperation({ summary: 'get assignment detail of a student' })
  async getAssignmentDetailForAUser(
    @Query('chapterId') chapterId: number,
    @Query('userId') userId: number,
    @Res() res,
  ) {
    try {
      let [err, success] =
        await this.submissionService.getAssignmentSubmissionDetailForUser(
          chapterId,
          userId,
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

  // put api endpoint: assessment/properting
  @Patch('/assessment/properting')
  @ApiOperation({ summary: 'Updating the assignment properting data' })
  async submitProperting(
    @Body() propertingPutBody: PropertingPutBody,
    @Query('assessment_submission_id') assessmentSubmissionId: number,
    @Res() res,
  ) {
    try {
      let [err, success] = await this.submissionService.submitProperting(
        assessmentSubmissionId,
        propertingPutBody,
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
  //recalcOnlyMCQ

  @RequirePermissions('editSubmission')
  @UseGuards(PermissionsGuard)
  @Patch('/assessment/recalcOnlyMCQ')
  @ApiOperation({ summary: 'Recalculating the MCQ score' })
  async recalcAndFixMCQForAssessment(
    @Query('assessment_outsourse_id') assessmentOutsourseId: number,
    @Res() res,
    @Req() req: any,
  ) {
    try {
      const roles = req.user[0]?.roles || [];
      if (!roles.includes('admin') && !roles.includes('instructor')) {
        throw new ForbiddenException(
          'Only admin or instructor can recalculate MCQ score',
        );
      }
      let [err, success] =
        await this.submissionService.recalcAndFixMCQForAssessment(
          assessmentOutsourseId,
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

  // Live session  submissions Tab admin side api

  @RequirePermissions('viewSubmission')
  @UseGuards(PermissionsGuard)
  @Get('livesession/zuvy_livechapter_submissions')
  @ApiQuery({
    name: 'bootcamp_id',
    required: true,
    type: String,
    description: 'Bootcamp Id',
  })
  @ApiQuery({
    name: 'searchTerm',
    required: false,
    type: String,
    description: 'Search by module or chapter name',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: String,
    description: 'Limit the number of results',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: String,
    description: 'Offset the results by this amount',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    description: 'Field to order by (submittedDate, name, email)',
    enum: ['title'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    description: 'Order direction (asc/desc)',
    enum: ['asc', 'desc'],
  })
  @ApiOperation({
    summary: 'Get chapter tracking data for Live sessions inside modules',
  })
  async getLiveChapterSubmissions(
    @Query('bootcamp_id') bootcamp_id: number,
    @Query('bootcampId') bootcampId: number,
    @Query('searchTerm') searchTerm: string,
    @Query('limit') limit: number,
    @Query('offset') offset: number,
    @Query('orderBy') orderBy: 'title',
    @Query('orderDirection') orderDirection: 'asc' | 'desc',
    @Res() res,
    @Req() req?: any,
  ) {
    try {
      // Service should return: { trackingData: [...], totalStudents: N }
      const effectiveBootcampId = bootcamp_id ?? bootcampId;
      const roleName = req.user[0]?.roles;
      const orgId = req.user[0]?.orgId;
      const [err, result] =
        await this.submissionService.getLiveChapterSubmissions(
          roleName,
          effectiveBootcampId,
          searchTerm,
          limit,
          offset,
          orderBy,
          orderDirection,
          orgId,
        );
      if (err) {
        return ErrorResponse.BadRequestException(
          err.message,
          err.statusCode,
        ).send(res);
      }
      return new SuccessResponse(
        'Submission of live sessions for modules has been fetched',
        200,
        result,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  // Live session submissions session chapter id wise data
  @Get('livesession/zuvy_livechapter_student_submission/:module_chapter_id')
  @ApiOperation({
    summary:
      'Get live session submission data for a module chapter (session view)',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: String,
    description: 'Limit the number of results',
  })
  @ApiQuery({
    name: 'bootcampId',
    required: false,
    type: Number,
    description: 'Filter students by bootcamp id',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: String,
    description: 'Offset the results by this amount',
  })
  @ApiQuery({
    name: 'name',
    required: false,
    type: String,
    description: 'Filter by student name',
  })
  @ApiQuery({
    name: 'email',
    required: false,
    type: String,
    description: 'Filter by student email',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    type: String,
    description: 'Filter by recording view status (Viewed or Not Viewed)',
  })
  @ApiQuery({
    name: 'batchId',
    required: false,
    type: Number,
    description: 'Filter by batch id',
  })
  @ApiQuery({
    name: 'batchName',
    required: false,
    type: String,
    description: 'Filter by batch name (partial match)',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    enum: ['name', 'email', 'status', 'batchId', 'batchName'],
    enumName: 'LiveSessionOrderBy',
    description: "Sort by 'name', 'email', 'status', 'batchId', or 'batchName'",
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    enum: ['asc', 'desc'],
    enumName: 'OrderDirection',
    description: "Sort direction 'asc' or 'desc'",
  })
  async getLiveChapterStudentSubmission(
    @Param('module_chapter_id') moduleChapterId: number,
    @Res() res: any,
    @Query('bootcampId') bootcampId?: number,
    @Query('bootcamp_id') bootcamp_id?: number,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
    @Query('name') name?: string,
    @Query('email') email?: string,
    @Query('status') status?: 'present' | 'absent',
    @Query('batchId') batchId?: number,
    @Query('batchName') batchName?: string,
    @Query('orderBy')
    orderBy?: 'name' | 'email' | 'status' | 'batchId' | 'batchName',
    @Query('orderDirection') orderDirection?: 'asc' | 'desc',
  ) {
    try {
      const effectiveBootcampId = bootcampId ?? bootcamp_id;
      const [err, result] =
        await this.submissionService.getLiveChapterStudentSubmission(
          moduleChapterId,
          effectiveBootcampId,
          limit,
          offset,
          name,
          email,
          status,
          orderBy,
          orderDirection,
          batchId,
          batchName,
        );
      if (err) {
        return ErrorResponse.BadRequestException(
          err.message,
          err.statusCode,
        ).send(res);
      }
      return new SuccessResponse(
        'Submission of live sessions for module chapter has been fetched',
        200,
        result,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  // Quiz submissions tab (admin side). The /submission prefix is readable by
  // enrolled students in PermissionsGuard, so these handlers also check the
  // caller's role.
  private assertQuizSubmissionViewer(req: any) {
    const roles: string[] = req.user?.[0]?.roles || [];
    if (!QUIZ_SUBMISSION_VIEWER_ROLES.some((role) => roles.includes(role))) {
      throw new ForbiddenException(
        'You are not authorized to view quiz submissions',
      );
    }
  }

  @RequirePermissions('viewSubmission')
  @Get('/quiz/summary/:bootcampId')
  @UseGuards(PermissionsGuard)
  @ApiOperation({
    summary:
      'Quiz submission summary of a bootcamp: module-wise quiz chapters with submitted / pending counts',
  })
  @ApiQuery({
    name: 'batchId',
    required: false,
    type: Number,
    description: 'Count only students of this batch',
  })
  @ApiQuery({
    name: 'searchQuiz',
    required: false,
    type: String,
    description: 'Search by quiz chapter title',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Number of modules per page',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'Number of modules to skip',
  })
  async getQuizSubmissionSummary(
    @Param('bootcampId') bootcampId: number,
    @Req() req,
    @Res() res,
    @Query('batchId') batchId?: number,
    @Query('searchQuiz') searchQuiz?: string,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
  ) {
    this.assertQuizSubmissionViewer(req);
    try {
      const [err, result] =
        await this.submissionService.getQuizSubmissionSummary(
          bootcampId,
          batchId,
          searchQuiz,
          limit,
          offset,
        );
      if (err) {
        return ErrorResponse.BadRequestException(
          err.message,
          err.statusCode,
        ).send(res);
      }
      return new SuccessResponse(
        'Quiz submission summary fetched',
        200,
        result,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @RequirePermissions('viewSubmission')
  @Get('/quiz/status/:bootcampId/:moduleId')
  @UseGuards(PermissionsGuard)
  @ApiOperation({
    summary:
      'Submitted / Not Submitted status of every enrolled student for a quiz chapter',
  })
  @ApiQuery({
    name: 'chapterId',
    required: true,
    type: Number,
    description: 'Quiz chapter id',
  })
  @ApiQuery({
    name: 'batchId',
    required: false,
    type: Number,
    description: 'Batch id (optional)',
  })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['submitted', 'notSubmitted'],
    description: 'Filter by submission status',
  })
  @ApiQuery({
    name: 'searchStudent',
    required: false,
    type: String,
    description: 'Search by student name, email or Student ID',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    enum: ['submittedDate', 'name', 'email', 'marks'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    enum: ['asc', 'desc'],
  })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'offset', required: false, type: Number })
  async getQuizStudentStatus(
    @Param('bootcampId') bootcampId: number,
    @Param('moduleId') moduleId: number,
    @Req() req,
    @Res() res,
    @Query('chapterId') chapterId: number,
    @Query('batchId') batchId?: number,
    @Query('status') status?: string,
    @Query('searchStudent') searchStudent?: string,
    @Query('orderBy') orderBy?: string,
    @Query('orderDirection') orderDirection?: string,
    @Query('limit') limit?: number,
    @Query('offset') offset?: number,
  ) {
    this.assertQuizSubmissionViewer(req);
    try {
      const [err, result] = await this.submissionService.getQuizStudentStatus(
        bootcampId,
        moduleId,
        chapterId,
        batchId,
        status,
        searchStudent,
        orderBy,
        orderDirection,
        limit,
        offset,
      );
      if (err) {
        return ErrorResponse.BadRequestException(
          err.message,
          err.statusCode,
        ).send(res);
      }
      return new SuccessResponse(
        'Quiz submission status of students fetched',
        200,
        result,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @RequirePermissions('viewSubmission')
  @Get('/quiz/report')
  @UseGuards(QuizChapterScopeGuard, PermissionsGuard)
  @ApiOperation({
    summary:
      'Quiz report of a chapter for one student (user_id / student_id) or all enrolled students, with Submitted / Not Submitted status and question-level answers',
  })
  @ApiQuery({ name: 'chapter_id', required: true, type: Number })
  @ApiQuery({
    name: 'user_id',
    required: false,
    type: Number,
    description: 'Report for this user only',
  })
  @ApiQuery({
    name: 'student_id',
    required: false,
    type: String,
    description:
      'Report for this Student ID only (must match user_id if both are given)',
  })
  @ApiQuery({ name: 'bootcamp_id', required: false, type: Number })
  @ApiQuery({ name: 'module_id', required: false, type: Number })
  @ApiQuery({ name: 'batch_id', required: false, type: Number })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({
    name: 'page_size',
    required: false,
    type: Number,
    description: 'Default 20, max 100',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    enum: ['submittedDate', 'name', 'email', 'marks'],
  })
  @ApiQuery({ name: 'orderDirection', required: false, enum: ['asc', 'desc'] })
  async getQuizReport(
    @Req() req,
    @Res() res,
    @Query('chapter_id') chapterId: number,
    @Query('user_id') userId?: string,
    @Query('student_id') studentId?: string,
    @Query('bootcamp_id') bootcampId?: number,
    @Query('module_id') moduleId?: number,
    @Query('batch_id') batchId?: number,
    @Query('page') page?: number,
    @Query('page_size') pageSize?: number,
    @Query('orderBy') orderBy?: string,
    @Query('orderDirection') orderDirection?: string,
  ) {
    this.assertQuizSubmissionViewer(req);
    try {
      const [err, result] = await this.submissionService.getQuizReport({
        chapterId,
        userId,
        studentId,
        bootcampId,
        moduleId,
        batchId,
        page,
        pageSize,
        orderBy,
        orderDirection,
      });
      if (err) {
        return ErrorResponse.BadRequestException(
          err.message,
          err.statusCode,
        ).send(res);
      }
      return new SuccessResponse('Quiz report fetched', 200, result).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }
}
