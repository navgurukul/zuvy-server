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
  Req,
  Res,
  UseGuards,
  UseInterceptors,
  ParseIntPipe,
  ParseArrayPipe,
} from '@nestjs/common';
import { Request } from 'express';
import { AdminAssessmentService } from './adminAssessment.service';
import {
  ApiTags,
  ApiBody,
  ApiOperation,
  ApiCookieAuth,
  ApiQuery,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { RolesGuard } from 'src/guards/roles.guard';
import { Roles } from 'src/decorators/roles.decorator';
import { STATUS_CODES } from 'src/helpers';
import { ErrorResponse, SuccessResponse } from 'src/errorHandler/handler';
import { TrackAction } from 'src/trackinglog/decorators/track-action.decorator';
import { TrackActionInterceptor } from 'src/trackinglog/interceptors/track-action.interceptor';
import { PermissionsGuard } from 'src/rbac/guards/permissions.guard';
import {
  AllowLearners,
  RequirePermissions,
} from 'src/rbac/decorators/require-permissions.decorator';
@Controller('admin')
@ApiTags('admin')
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
  }),
)
@UseGuards(JwtAuthGuard, PermissionsGuard, RolesGuard)
@ApiBearerAuth('JWT-auth')
@UseInterceptors(TrackActionInterceptor)
export class AdminAssessmentController {
  constructor(private adminAssessmentService: AdminAssessmentService) {}

  @RequirePermissions('viewSubmission')
  @Get('bootcampAssessment/bootcamp_id:bootcamp_id')
  @ApiOperation({ summary: 'Get the assessment of bootcamp' })
  @ApiQuery({
    name: 'searchAssessment',
    required: false,
    type: String,
    description: 'Search by assessment name',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    enum: ['title'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    enum: ['asc', 'desc'],
  })
  @ApiBearerAuth('JWT-auth')
  async BootcampAssessment(
    @Req() req: Request,
    @Param('bootcamp_id') bootcampID: number,
    @Query('searchAssessment') searchAssessment: string,
    @Query('orderBy') orderBy: 'title',
    @Query('orderDirection') orderDirection: 'asc' | 'desc',
  ) {
    const roleName = req.user[0]?.roles;
    const orgId = req.user[0]?.orgId;
    return this.adminAssessmentService.getBootcampAssessment(
      roleName,
      bootcampID,
      searchAssessment,
      orderBy,
      orderDirection,
      orgId,
    );
  }

  @RequirePermissions('viewSubmission')
  @Get('assessment/students/assessment_id:assessment_id')
  @ApiOperation({ summary: 'Get the students of assessment' })
  @ApiQuery({
    name: 'searchStudent',
    required: false,
    type: String,
    description: 'Search by name or email',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'total data fetched:',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'skip data',
  })
  @ApiQuery({
    name: 'batchId',
    required: false,
    type: Number,
    description: 'Filter by batch ID',
  })
  @ApiQuery({
    name: 'qualified',
    required: false,
    type: String,
    description: 'Filter by qualification status (true/false/all)',
    enum: ['true', 'false', 'all'],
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
  @ApiBearerAuth('JWT-auth')
  async AssessmentStudents(
    @Req() req: Request,
    @Param('assessment_id') assessmentID: number,
    @Query('searchStudent') searchStudent: string,
    @Query('limit') limit,
    @Query('offset') offset,
    @Query('batchId') batchId: number,
    @Query('qualified') qualified: string,
    @Query('orderBy') orderBy: string,
    @Query('orderDirection') orderDirection: string,
  ) {
    return this.adminAssessmentService.getSubmissionsListOfAssessment(
      req,
      assessmentID,
      searchStudent,
      limit ? Number(limit) : undefined,
      Number(offset) || 0,
      batchId ? Number(batchId) : undefined,
      qualified,
      orderBy,
      orderDirection,
    );
  }

  @RequirePermissions('viewSubmission')
  @AllowLearners()
  @Get('assessment/submission/user_id:user_id')
  @ApiOperation({ summary: 'Get the submission of student' })
  @ApiBearerAuth('JWT-auth')
  async AssessmentSubmission(
    @Req() req: Request,
    @Param('user_id') userID: number,
    @Query('submission_id') submissionID: number,
  ) {
    return this.adminAssessmentService.getUserAssessmentSubmission(
      req,
      submissionID,
      userID,
    );
  }

  @RequirePermissions('viewSubmission')
  @Get(':bootcamp_id/assessments')
  @ApiOperation({ summary: 'Get all assessments for a bootcamp' })
  @ApiBearerAuth('JWT-auth')
  async AssessmentsAndStudents(
    @Param('bootcamp_id') bootcampID: number,
    @Res() res,
  ) {
    try {
      const result =
        await this.adminAssessmentService.getAssessmentsAndStudents(bootcampID);

      if (result.statusCode === STATUS_CODES.NOT_FOUND) {
        return ErrorResponse.BadRequestException(result.message).send(res);
      }

      return new SuccessResponse(
        'Assessments retrieved successfully',
        STATUS_CODES.OK,
        result,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @Get('bootcampModuleCompletion/bootcamp_id:bootcamp_id')
  @ApiOperation({ summary: 'Get module completion data of a bootcamp' })
  @ApiQuery({
    name: 'searchVideos',
    required: false,
    type: String,
    description: 'Search by video name',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'limit',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'offset',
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
  @ApiBearerAuth('JWT-auth')
  async BootcampModuleCompletion(
    @Param('bootcamp_id') bootcampID: number,
    @Query('searchVideos') searchVideos: string,
    @Query('limit') limit: number,
    @Query('offset') offSet: number,
    @Query('orderBy') orderBy: 'title',
    @Query('orderDirection') orderDirection: 'asc' | 'desc',
    @Req() req,
  ) {
    const roleName = req.user[0]?.roles;
    const orgId = req.user[0]?.orgId;
    return this.adminAssessmentService.getBootcampModuleCompletion(
      roleName,
      bootcampID,
      searchVideos,
      limit,
      offSet,
      orderBy,
      orderDirection,
      orgId,
    );
  }

  @RequirePermissions('viewSubmission')
  @Get('moduleChapter/students/chapter_id:chapter_id')
  @ApiOperation({ summary: 'Get students of a module chapter' })
  @ApiQuery({
    name: 'searchStudent',
    required: false,
    type: String,
    description: 'Search by name, email or Student ID',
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
    description: 'limit',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'offset',
  })
  @ApiQuery({
    name: 'orderBy',
    required: false,
    type: String,
    description: 'Field to order by (name, email, completedAt)',
    enum: ['name', 'email', 'completedAt'],
  })
  @ApiQuery({
    name: 'orderDirection',
    required: false,
    type: String,
    description: 'Order direction (asc/desc)',
    enum: ['asc', 'desc'],
  })
  @ApiBearerAuth('JWT-auth')
  async ModuleChapterStudents(
    @Param('chapter_id') chapterID: number,
    @Query('searchStudent') searchStudent: string,
    @Query('batchId') batchId: number,
    @Query('limit') limit: number,
    @Query('offset') offSet: number,
    @Query('orderBy') orderBy: 'name' | 'email' | 'completedAt',
    @Query('orderDirection') orderDirection: 'asc' | 'desc',
  ) {
    return this.adminAssessmentService.getModuleChapterStudents(
      chapterID,
      searchStudent,
      batchId,
      limit,
      offSet,
      orderBy,
      orderDirection,
    );
  }

  @Get('/leaderBoard/bootcampId:bootcampId')
  @ApiOperation({ summary: 'Get the leaderboard' })
  @ApiQuery({
    name: 'criteria',
    required: false,
    type: String,
    description: 'criteria',
  })
  @ApiQuery({
    name: 'assessmentOutsourseId',
    required: false,
    type: [Number],
    description: 'assessmentOutsourseId',
  })
  @ApiQuery({
    name: 'limit',
    type: Number,
    description: 'limit',
    required: false,
  })
  @ApiQuery({
    name: 'offset',
    type: Number,
    description: 'offset',
    required: false,
  })
  @ApiBearerAuth('JWT-auth')
  async getAdminLeaderboard(
    @Param('bootcampId') bootcampId: number,
    @Query('criteria')
    criteria: 'attendance' | 'bootcampProgress' | 'assessmentScore',
    @Query('assessmentOutsourseId') assessmentOutsourseId: number | number[],
    @Query('limit') limit: number,
    @Query('offset') offset: number,
  ) {
    return this.adminAssessmentService.getLeaderboardByCriteria(
      bootcampId,
      criteria,
      assessmentOutsourseId,
      limit,
      offset,
    );
  }

  @RequirePermissions('reattemptSubmission')
  @Post('assessment/approve-reattempt')
  @ApiOperation({ summary: 'Approve re-attempt for an assessment submission' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'approve_reattempt',
    resourceType: 'assessment',
    permissionName: 'editAssessment',
    getResourceName: (result) => result?.data?.title || 'Assessment',
  })
  async approveReattempt(
    @Query('assessmentSubmissionId') assessmentSubmissionId: number,
    @Req() req: Request,
    @Res() res,
  ): Promise<any> {
    try {
      let [err, success] = await this.adminAssessmentService.approveReattempt(
        assessmentSubmissionId,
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

  @RequirePermissions('reattemptSubmission')
  @Delete('assessment/reject-reattempt')
  @ApiOperation({ summary: 'Reject re-attempt for an assessment submission' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'reject_reattempt',
    resourceType: 'assessment',
    permissionName: 'editAssessment',
    getResourceName: (result) => result?.data?.title || 'Assessment',
  })
  async rejectReattempt(
    @Query('assessmentSubmissionId') assessmentSubmissionId: number,
    @Req() req: Request,
    @Res() res,
  ): Promise<any> {
    try {
      let [err, success] = await this.adminAssessmentService.rejectReattempt(
        assessmentSubmissionId,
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

  @RequirePermissions('viewSubmission')
  @AllowLearners()
  @Get('/getOpenEndedSolutionForStudents/assessmentSubmissionId')
  @ApiOperation({ summary: 'Get open ended solution of a particular student' })
  @ApiBearerAuth('JWT-auth')
  async getOpenEndedSolutionForStudents(
    @Query('assessmentSubmissionId') assessmentSubmissionId: number,
    @Res() res,
  ): Promise<any> {
    try {
      let [err, success] =
        await this.adminAssessmentService.getOpenEndedSolutionForStudents(
          assessmentSubmissionId,
        );
      if (err) {
        return ErrorResponse.BadRequestException(err.message).send(res);
      }
      return new SuccessResponse(
        success.message,
        success.statusCode,
        'data' in success ? success.data : undefined,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @Get('/overall-analysis')
  @ApiOperation({
    summary:
      'Get overall analysis of all students in a batch — attendance, assessment scores, mentor, college, degree, LinkedIn',
  })
  @ApiBearerAuth('JWT-auth')
  @ApiQuery({ name: 'batchId', required: true, type: Number })
  @ApiQuery({ name: 'userId', required: false, type: Number })
  async getOverallAnalysis(
    @Query('batchId') batchId: string,
    @Query('userId') userId: string,
    @Res() res,
  ) {
    try {
      const parsedBatchId = parseInt(batchId, 10);
      const parsedUserId = userId ? parseInt(userId, 10) : undefined;
      if (isNaN(parsedBatchId)) {
        throw new BadRequestException('batchId must be a valid number');
      }

      if (userId && isNaN(parsedUserId)) {
        throw new BadRequestException('userId must be a valid number');
      }

      const result = await this.adminAssessmentService.getOverallAnalysis(
        parsedBatchId,
        parsedUserId,
      );
      if (result.statusCode === STATUS_CODES.NOT_FOUND) {
        return ErrorResponse.BadRequestException(result.message).send(res);
      }
      return new SuccessResponse(
        result.message,
        result.statusCode,
        result.data,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @Get('/assessment-performance/:bootcampId')
  @ApiOperation({ summary: 'Get assessment performance' })
  @ApiBearerAuth('JWT-auth')
  @ApiQuery({ name: 'assessmentId', required: false, type: Number })
  @ApiQuery({ name: 'userId', required: false, type: Number })
  @ApiQuery({
    name: 'percentages',
    required: false,
    type: Number,
    isArray: true,
  })
  async getAssessmentPerformance(
    @Param('bootcampId', ParseIntPipe) bootcampId: number,
    @Query('assessmentId') assessmentId?: string,
    @Query('userId') userId?: string,
    @Query(
      'percentages',
      new ParseArrayPipe({
        items: Number,
        optional: true,
        separator: ',',
      }),
    )
    percentages?: number[],
  ) {
    try {
      // Parse optional number parameters manually
      const parsedAssessmentId = assessmentId
        ? parseInt(assessmentId)
        : undefined;
      const parsedUserId = userId ? parseInt(userId) : undefined;

      // Validate parsed numbers
      if (assessmentId && isNaN(parsedAssessmentId)) {
        throw new BadRequestException('assessmentId must be a valid number');
      }
      if (userId && isNaN(parsedUserId)) {
        throw new BadRequestException('userId must be a valid number');
      }

      return await this.adminAssessmentService.getAssessmentStats(
        bootcampId,
        parsedAssessmentId,
        parsedUserId,
        percentages,
      );
    } catch (error) {
      throw new BadRequestException(error.message);
    }
  }
}
