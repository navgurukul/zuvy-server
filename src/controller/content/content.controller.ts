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
  UseGuards,
  Res,
  UseInterceptors,
  ParseIntPipe,
  UploadedFile,
  InternalServerErrorException,
  BadGatewayException,
  UploadedFiles,
  NotFoundException,
} from '@nestjs/common';
import { ContentService } from './content.service';
import {
  ApiTags,
  ApiBody,
  ApiOperation,
  ApiQuery,
  ApiConsumes,
  getSchemaPath,
  ApiExtraModels,
  ApiParam,
} from '@nestjs/swagger';
import { ApiBearerAuth } from '@nestjs/swagger';
import {
  moduleDto,
  chapterDto,
  quizBatchDto,
  // quizDto,
  reOrderDto,
  ReOrderModuleBody,
  EditChapterDto,
  openEndedDto,
  CreateAssessmentBody,
  UpdateProblemDto,
  deleteQuestionDto,
  UpdateOpenEndedDto,
  CreateTagDto,
  projectDto,
  CreateChapterDto,
  formBatchDto,
  editFormBatchDto,
  CreateTypeDto,
  CreateAndEditFormBody,
  CreateQuizzesDto,
  EditQuizBatchDto,
  AddQuizVariantsDto,
  deleteQuestionOrVariantDto,
  UpdateChapterDto,
  ChapterManualLockDto,
} from './dto/content.dto';
import { RolesGuard } from 'src/guards/roles.guard';
import { Roles } from 'src/decorators/roles.decorator';
import { ErrorResponse, SuccessResponse } from 'src/errorHandler/handler';
import { Response } from 'express';
import { complairDateTyeps } from 'src/helpers/index';
import {
  FileInterceptor,
  FilesInterceptor,
} from '@nestjs/platform-express/multer';
import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { TrackAction } from 'src/trackinglog/decorators/track-action.decorator';
import { TrackActionInterceptor } from 'src/trackinglog/interceptors/track-action.interceptor';
import { PermissionsGuard } from 'src/rbac/guards/permissions.guard';
import { SkipOrgCheck } from 'src/rbac/decorators/skip-org-check.decorator';
import {
  AllowLearners,
  RequirePermissions,
} from 'src/rbac/decorators/require-permissions.decorator';
@Controller('content')
@ApiTags('content')
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
    forbidNonWhitelisted: true,
  }),
)
@UseGuards(JwtAuthGuard, PermissionsGuard, RolesGuard)
@UseInterceptors(TrackActionInterceptor)
@ApiBearerAuth('JWT-auth')
export class ContentController {
  constructor(private contentService: ContentService) {}

  @RequirePermissions('createModule')
  @Post('/modules/:bootcampId')
  @ApiOperation({ summary: 'Create the module of a particular bootcamp' })
  @ApiQuery({
    name: 'typeId',
    required: true,
    type: Number,
    description: 'type id',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'create_module',
    resourceType: 'module',
    permissionName: 'createModule',
    getResourceName: (result) => {
      const moduleName =
        result?.module?.[0]?.name || result?.module?.name || 'Module';
      const courseName = result?.courseName || '';
      return courseName
        ? `${moduleName} for course name ${courseName}`
        : moduleName;
    },
  })
  async createModule(
    @Body() moduleData: moduleDto,
    @Param('bootcampId') bootcampId: number,
    @Query('typeId') typeId: number,
  ) {
    const res = await this.contentService.createModuleForCourse(
      bootcampId,
      moduleData,
      typeId,
    );
    return res;
  }

  @RequirePermissions('createModule')
  @Post('/projects/:bootcampId')
  @ApiOperation({ summary: 'Create a project of a particular bootcamp' })
  @ApiQuery({
    name: 'typeId',
    required: true,
    type: Number,
    description: 'type id',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'create_project',
    resourceType: 'project',
    permissionName: 'createProject',
    getResourceName: (result, params) =>
      params?.title || result?.data?.title || 'Project',
  })
  async createProject(
    @Body() projectData: projectDto,
    @Param('bootcampId') bootcampId: number,
    @Query('typeId') typeId: number,
  ) {
    const res = await this.contentService.createProjectForCourse(
      bootcampId,
      projectData,
      typeId,
    );
    return res;
  }

  @SkipOrgCheck()
  @RequirePermissions('viewModule')
  @AllowLearners()
  @Get('/project/:id')
  @ApiOperation({ summary: 'Get the project details of a particular bootcamp' })
  @ApiQuery({
    name: 'bootcampId',
    required: true,
    type: Number,
    description: 'bootcamp id',
  })
  @ApiBearerAuth('JWT-auth')
  async getProjectDetails(
    @Param('id') id: number,
    @Query('bootcampId') bootcampId: number,
  ) {
    const res = await this.contentService.getProjectDetails(bootcampId, id);
    return res;
  }

  @RequirePermissions('editModule')
  @Patch('/updateProjects/:projectId')
  @ApiOperation({ summary: 'Update the project' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_project',
    resourceType: 'project',
    permissionName: 'editProject',
    getResourceName: (result, params) =>
      params?.title || result?.data?.title || 'Project',
  })
  async updateProject(
    @Body() projectData: projectDto,
    @Param('projectId') projectId: number,
  ) {
    const res = await this.contentService.updateProjectDetails(
      projectId,
      projectData,
    );
    return res;
  }

  @RequirePermissions('deleteModule')
  @Delete('/deleteProject/:projectId')
  @ApiOperation({ summary: 'Delete the project' })
  @ApiQuery({
    name: 'bootcampId',
    required: true,
    type: Number,
    description: 'bootcamp id',
  })
  @ApiQuery({
    name: 'moduleId',
    required: true,
    type: Number,
    description: 'module id',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'delete_project',
    resourceType: 'project',
    permissionName: 'deleteProject',
    getResourceName: (result) => result?.data?.title || 'Project',
  })
  async deleteProject(
    @Param('projectId') projectId: number,
    @Query('bootcampId') bootcampId: number,
    @Query('moduleId') moduleId: number,
  ) {
    const res = await this.contentService.deleteProjectForBootcamp(
      projectId,
      moduleId,
      bootcampId,
    );
    return res;
  }

  @RequirePermissions('createChapter')
  @Post('/chapter')
  @ApiOperation({ summary: 'Create a chapter for this module' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'create_chapter',
    resourceType: 'chapter',
    permissionName: 'createChapter',
    getResourceName: (result) => {
      const chapterTitle = result?.module?.[0]?.title || 'Chapter';
      const courseName = result?.courseName || '';
      return courseName
        ? `${chapterTitle} for course name ${courseName}`
        : chapterTitle;
    },
    getTrackingContext: (result, params) => ({
      chapterId:
        (result?.chapterId ??
          result?.module?.[0]?.id ??
          Number(params?.chapterId)) ||
        null,
      moduleId:
        (result?.moduleId ??
          result?.module?.[0]?.moduleId ??
          Number(params?.moduleId)) ||
        null,
      bootcampId: (result?.bootcampId ?? Number(params?.bootcampId)) || null,
      moduleName:
        (result?.moduleName ??
          result?.module?.[0]?.name ??
          params?.moduleName) ||
        null,
    }),
  })
  async createChapter(@Body() chapterData: CreateChapterDto) {
    return this.contentService.createChapterForModule(
      chapterData.moduleId,
      chapterData.topicId,
      chapterData.bootcampId,
      chapterData.videoDurationSeconds,
    );
  }

  @RequirePermissions('createMcq')
  @Post('/:orgId/quiz')
  @ApiOperation({ summary: 'Create a quiz' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'create_quiz',
    resourceType: 'quiz',
    displayType: 'a mcq question',
    permissionName: 'createMcq',
    getResourceName: (result, params) => {
      const quizzes = params?.quizzes;
      if (Array.isArray(quizzes) && quizzes.length > 0) {
        // Prefer an explicit variant question text when variants are provided
        const firstQuiz = quizzes[0] || {};
        const firstVariant =
          Array.isArray(firstQuiz.variantMCQs) &&
          firstQuiz.variantMCQs.length > 0
            ? firstQuiz.variantMCQs[0]?.question
            : null;

        if (firstVariant) return firstVariant;

        const title = firstQuiz?.title || 'Quiz';
        const count = quizzes.length;
        return count > 1 ? `${title} (+${count - 1} more)` : title;
      }
      return result?.data?.title || result?.data?.name || 'Quiz';
    },
  })
  async createQuizForModule(
    @Param('orgId') orgId: number,
    @Body() quizQuestions: CreateQuizzesDto,
    @Res() res,
  ): Promise<object> {
    try {
      let [err, success] = await this.contentService.createQuizForModule({
        orgId,
        ...quizQuestions,
      });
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

  @RequirePermissions('editChapter')
  @Put('/editAssessment/:assessmentOutsourseId/:chapterId')
  @ApiOperation({ summary: 'Edit the assessment for this module' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_chapter',
    resourceType: 'chapter',
    permissionName: 'editChapter',
    getResourceName: (result) => {
      return result?.data?.title || result?.before?.title || 'Assessment';
    },
    getTrackingContext: (result, params) => ({
      chapterId: (result?.chapterId ?? Number(params?.chapterId)) || null,
      moduleId: (result?.moduleId ?? Number(params?.moduleId)) || null,
      bootcampId: (result?.bootcampId ?? Number(params?.bootcampId)) || null,
      moduleName: (result?.moduleName ?? params?.moduleName) || null,
    }),
  })
  async editAssessment(
    @Body() assessmentBody: CreateAssessmentBody,
    @Param('assessmentOutsourseId') assessmentOutsourseId: number,
    @Param('chapterId') chapterId: number,
  ) {
    const res = await this.contentService.editAssessment(
      assessmentOutsourseId,
      assessmentBody,
      chapterId,
    );
    return res;
  }

  @SkipOrgCheck()
  @RequirePermissions('viewModule')
  @AllowLearners()
  @Get('/allModules/:bootcampId')
  @ApiOperation({ summary: 'Get all modules of a course' })
  @ApiBearerAuth('JWT-auth')
  async getAllModules(@Param('bootcampId') bootcampId: number, @Req() req) {
    const roleName = req.user[0]?.roles;
    const orgId = req.user[0]?.orgId;
    const res = await this.contentService.getAllModuleByBootcampId(
      bootcampId,
      roleName,
      orgId,
    );
    return res;
  }

  @SkipOrgCheck()
  @RequirePermissions('viewChapter')
  @AllowLearners()
  @Get('/allChaptersOfModule/:moduleId')
  @ApiOperation({ summary: 'Get all the chapters of a module' })
  @ApiBearerAuth('JWT-auth')
  async getChapterDetailsOfModule(
    @Param('moduleId') moduleId: number,
    @Req() req,
  ) {
    const roleName = req.user[0]?.roles;
    const orgId = req.user[0]?.orgId;
    const res = await this.contentService.getAllChaptersOfModule(
      roleName,
      moduleId,
      orgId,
    );
    return res;
  }

  @SkipOrgCheck()
  @RequirePermissions('viewChapter')
  @AllowLearners()
  @Get('/chapterDetailsById/:chapterId')
  @ApiOperation({ summary: 'Get chapter details by id' })
  @ApiQuery({
    name: 'moduleId',
    required: true,
    type: Number,
    description: 'module Id',
  })
  @ApiQuery({
    name: 'bootcampId',
    required: true,
    type: Number,
    description: 'bootcamp Id',
  })
  @ApiQuery({
    name: 'topicId',
    required: true,
    type: Number,
    description: 'topic Id',
  })
  @ApiQuery({
    name: 'batchId',
    required: false,
    type: Number,
    description: 'batch Id',
  })
  @ApiBearerAuth('JWT-auth')
  async getChapterDetailsById(
    @Param('chapterId') chapterId: number,
    @Query('bootcampId') bootcampId: number,
    @Query('moduleId') moduleId: number,
    @Query('topicId') topicId: number,
    @Query('batchId') batchId: number,
    @Req() req,
  ) {
    const userRole = req.user[0]?.roles;
    return this.contentService.getChapterDetailsById(
      chapterId,
      bootcampId,
      moduleId,
      topicId,
      userRole,
      batchId,
    );
  }

  @RequirePermissions('editModule')
  @Put('/editModuleOfBootcamp/:bootcampId')
  @ApiOperation({ summary: 'Drag and drop modules in a bootcamp' })
  @ApiQuery({
    name: 'moduleId',
    required: true,
    type: Number,
    description: 'module Id',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_module',
    resourceType: 'module',
    displayType: 'chapter',
    permissionName: 'editModule',
    getResourceName: (result) => {
      return result?.data?.name || result?.module?.name || 'Module';
    },
  })
  async reOrderModules(
    @Body() reOrder: ReOrderModuleBody,
    @Param('bootcampId') bootcampId: number,
    @Query('moduleId') moduleId: number,
  ) {
    const res = await this.contentService.updateOrderOfModules(
      reOrder,
      bootcampId,
      moduleId,
    );
    return res;
  }

  @RequirePermissions('deleteModule')
  @Delete('/deleteModule/:bootcampId')
  @ApiOperation({ summary: 'Delete the module' })
  @ApiQuery({
    name: 'moduleId',
    required: true,
    type: Number,
    description: 'module Id',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'delete_module',
    resourceType: 'module',
    permissionName: 'deleteModule',
    getResourceName: (result) => {
      const moduleName =
        result?.moduleName ||
        result?.data?.name ||
        result?.module?.name ||
        'Module';
      const batchName = result?.batchName || result?.data?.batchName || '';
      let courseName = result?.courseName || result?.data?.courseName || '';
      if (!courseName) courseName = 'Unknown';
      let desc = moduleName;
      if (batchName) desc += ` for Batch ${batchName}`;
      desc += ` for course name ${courseName}`;
      return desc;
    },
  })
  async deleteModule(
    @Param('bootcampId') bootcampId: number,
    @Query('moduleId') moduleId: number,
  ): Promise<object> {
    const res = await this.contentService.deleteModule(moduleId, bootcampId);
    return res;
  }

  @RequirePermissions('editChapter')
  @Put('/editChapterOfModule/:moduleId')
  @ApiOperation({ summary: 'Drag and drop modules in a bootcamp' })
  @ApiQuery({
    name: 'chapterId',
    required: true,
    type: Number,
    description: 'chapter id',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_chapter',
    resourceType: 'chapter',
    permissionName: 'editChapter',
    getResourceName: (result) => {
      return result?.chapter?.[0]?.title || 'Chapter';
    },
    getTrackingContext: (result, params) => ({
      chapterId:
        (result?.chapterId ??
          result?.chapter?.[0]?.id ??
          Number(params?.chapterId)) ||
        null,
      moduleId: (result?.moduleId ?? Number(params?.moduleId)) || null,
      bootcampId: (result?.bootcampId ?? Number(params?.bootcampId)) || null,
      moduleName:
        (result?.moduleName ?? result?.module?.name ?? params?.moduleName) ||
        null,
    }),
  })
  async editChapter(
    @Body() reOrder: EditChapterDto,
    @Param('moduleId') moduleId: number,
    @Query('chapterId') chapterId: number,
  ) {
    const res = await this.contentService.editChapter(
      reOrder,
      moduleId,
      chapterId,
    );
    return res;
  }

  @RequirePermissions('editChapter')
  @Patch('/chapterLock/:chapterId')
  @ApiOperation({ summary: 'Manually lock or unlock a single chapter' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_chapter',
    resourceType: 'chapter',
    permissionName: 'editChapter',
    getResourceName: (result) => {
      const state = result?.chapter?.isLock ? 'locked' : 'unlocked';
      return `${state} chapter "${result?.chapter?.title || 'Chapter'}"`;
    },
    getTrackingContext: (result, params) => ({
      chapterId: (result?.chapter?.id ?? Number(params?.chapterId)) || null,
      moduleId: result?.chapter?.moduleId || null,
    }),
  })
  async updateChapterLock(
    @Param('chapterId', ParseIntPipe) chapterId: number,
    @Body() chapterLockDto: ChapterManualLockDto,
  ) {
    return this.contentService.updateChapterLock(
      chapterId,
      chapterLockDto.isLock,
    );
  }

  @RequirePermissions('deleteChapter')
  @Delete('/deleteChapter/:moduleId')
  @ApiOperation({ summary: 'Delete the chapter' })
  @ApiQuery({
    name: 'chapterId',
    required: true,
    type: Number,
    description: 'chapter Id',
  })
  @ApiQuery({
    name: 'assignmentId',
    required: false,
    type: Number,
    description: 'assignment id alias for chapter id',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'delete_chapter',
    resourceType: 'chapter',
    permissionName: 'deleteChapter',
    getResourceName: (result) => {
      const chapterTitle =
        result?.chapter?.title || result?.chapter?.[0]?.title || 'Chapter';
      const courseName = result?.courseName || '';

      return courseName
        ? `${chapterTitle} for course name ${courseName}`
        : chapterTitle;
    },
    getTrackingContext: (result, params) => ({
      chapterId:
        (result?.chapterId ??
          result?.chapter?.id ??
          result?.chapter?.[0]?.id ??
          Number(params?.chapterId)) ||
        null,
      moduleId: (result?.moduleId ?? Number(params?.moduleId)) || null,
      bootcampId: (result?.bootcampId ?? Number(params?.bootcampId)) || null,
      moduleName: (result?.moduleName ?? params?.moduleName) || null,
    }),
  })
  async deleteChapter(
    @Param('moduleId') moduleId: number,
    @Query('chapterId') chapterId: number,
    @Query('assignmentId') assignmentId?: number,
  ): Promise<object> {
    const resolvedChapterId = Number(chapterId ?? assignmentId);
    const res = await this.contentService.deleteChapter(
      resolvedChapterId,
      moduleId,
    );
    return res;
  }

  @RequirePermissions('viewMcq')
  @Get('/:orgId/allQuizQuestions')
  @ApiOperation({ summary: 'Get all quiz Questions' })
  @ApiQuery({
    name: 'tagId',
    required: false,
    type: Number,
    isArray: true,
    description: 'Filter by tag IDs',
  })
  @ApiQuery({
    name: 'difficulty',
    required: false,
    enum: ['Easy', 'Medium', 'Hard'],
    isArray: true,
    description: 'Filter by difficulty',
  })
  @ApiQuery({
    name: 'searchTerm',
    required: false,
    type: String,
    description: 'Search by question title or content',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Number of records to fetch',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'Number of records to skip',
  })
  @ApiBearerAuth('JWT-auth')
  async getAllQuizQuestions(
    @Param('orgId') orgId: number,
    @Query('tagId') tagId: number[],
    @Query('difficulty')
    difficulty: ('Easy' | 'Medium' | 'Hard') | ('Easy' | 'Medium' | 'Hard')[],
    @Query('searchTerm') searchTerm: string,
    @Query('limit') limit: number,
    @Query('offset') offSet: number,
    @Req() req,
  ): Promise<object> {
    const roleName = req.user[0]?.roles;
    const userId = req.user[0]?.id;
    const res = await this.contentService.getAllQuizQuestions(
      roleName,
      tagId,
      difficulty,
      searchTerm,
      limit,
      offSet,
      userId,
      orgId,
    );
    return res;
  }

  @RequirePermissions('editCodingQuestion')
  @Patch('/:orgId/updateCodingQuestion/:questionId')
  @ApiOperation({ summary: 'Update the coding question for this module' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_coding_question',
    resourceType: 'codingQuestion',
    permissionName: 'editCodingQuestion',
    getResourceName: (result, params) =>
      params?.title || result?.data?.title || 'Coding Question',
  })
  async updateCodingQuestionForModule(
    @Param('orgId') orgId: number,
    @Body() codingQuestions: UpdateProblemDto,
    @Param('questionId') questionId: number,
  ) {
    const res = await this.contentService.updateCodingProblemForModule(
      questionId,
      codingQuestions,
      orgId,
    );
    return res;
  }

  @RequirePermissions('viewCodingQuestion')
  @Get('/:orgId/allCodingQuestions')
  @ApiOperation({ summary: 'Get all coding Questions' })
  @ApiQuery({
    name: 'tagId',
    required: false,
    type: Number,
    isArray: true,
    description: 'Filter by tag IDs',
  })
  @ApiQuery({
    name: 'difficulty',
    required: false,
    enum: ['Easy', 'Medium', 'Hard'],
    isArray: true,
    description: 'Filter by difficulty',
  })
  @ApiQuery({
    name: 'searchTerm',
    required: false,
    type: String,
    description: 'Search by question title or content',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Number of records to fetch',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'Number of records to skip',
  })
  @ApiBearerAuth('JWT-auth')
  async getAllCodingQuestions(
    @Param('orgId') orgId: number,
    @Query('tagId') tagId: number[],
    @Query('difficulty')
    difficulty: ('Easy' | 'Medium' | 'Hard') | ('Easy' | 'Medium' | 'Hard')[],
    @Query('searchTerm') searchTerm: string,
    @Query('limit') limit: number,
    @Query('offset') offSet: number,
    @Req() req,
  ): Promise<object> {
    const roleName = req.user[0]?.roles;
    const userId = req.user[0]?.id;
    const res = await this.contentService.getAllCodingQuestions(
      roleName,
      tagId,
      difficulty,
      searchTerm,
      limit,
      offSet,
      userId,
      orgId,
    );
    return res;
  }

  @RequirePermissions('deleteCodingQuestion')
  @Delete('/:orgId/deleteCodingQuestion')
  @ApiOperation({ summary: 'Delete coding question' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'delete_coding_question',
    resourceType: 'codingQuestion',
    permissionName: 'deleteCodingQuestion',
    getResourceName: (result, params) => {
      const titleFromParams = params?.questionTitle;
      if (titleFromParams) return titleFromParams;

      const titles = result?.questionTitles || result?.questionTitle;
      if (Array.isArray(titles)) {
        if (titles.length === 1) return titles[0];
        return titles.join(', ');
      }
      if (titles) return titles;

      const ids = params?.questionIds;
      const count = Array.isArray(ids) ? ids.length : 1;
      return `${count} Coding Question${count > 1 ? 's' : ''}`;
    },
  })
  async deleteCodingQuestion(
    @Param('orgId') orgId: number,
    @Body() questionIds: deleteQuestionDto,
    @Req() req,
    @Res() res: Response,
  ) {
    try {
      const result = await this.contentService.deleteCodingProblem(
        questionIds,
        orgId,
      );
      if (result.status && result.status === 'error') {
        return ErrorResponse.BadRequestException(
          result.message,
          result.code,
        ).send(res);
      }
      req['trackingData'] = { questionTitle: result?.questionTitle };
      return new SuccessResponse(result.message, result.code, result).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @RequirePermissions('editMcq')
  @Post('/:orgId/editquiz')
  @ApiOperation({ summary: 'Edit a quiz' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_quiz',
    resourceType: 'quiz',
    displayType: 'the mcq question',
    permissionName: 'editMcq',
    getResourceName: (result, params) =>
      params?.title || result?.data?.title || result?.data?.name || 'Quiz',
  })
  async editQuizForModule(
    @Param('orgId') orgId: number,
    @Body() quizUpdates: EditQuizBatchDto,
    @Res() res,
  ) {
    try {
      let [err, success] = await this.contentService.editQuizQuestion(
        quizUpdates,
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

  @RequirePermissions('deleteMcq')
  @Delete('/:orgId/deleteQuizQuestion')
  @ApiOperation({ summary: 'Delete quiz question' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'delete_quiz_question',
    resourceType: 'quiz',
    permissionName: 'deleteMcq',
    getResourceName: (result, params) => {
      const ids = params?.questionIds;
      const count = Array.isArray(ids) ? ids.length : 1;
      return `${count} Quiz Question${count > 1 ? 's' : ''}`;
    },
  })
  async deleteQuizQuestion(
    @Param('orgId') orgId: number,
    @Body() questionIds: deleteQuestionDto,
    @Res() res: Response,
  ) {
    try {
      const result = await this.contentService.deleteQuiz(questionIds, orgId);
      if (result.status && result.status === 'error') {
        return ErrorResponse.BadRequestException(
          result.message,
          result.code,
        ).send(res);
      }
      return new SuccessResponse(result.message, result.code, result).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @RequirePermissions('createTopic')
  @Post('/createTag')
  @ApiOperation({
    summary: 'Create single or multiple tags for the curriculum',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'create_tag',
    resourceType: 'tag',
    permissionName: 'createCodingQuestion',
    getResourceName: (result) =>
      result?.data?.name || result?.tag?.name || 'Tag',
  })
  async createTag(@Body() tagData: CreateTagDto) {
    const res = await this.contentService.createTag(tagData);
    return res;
  }

  @Get('/allTags')
  @ApiOperation({ summary: 'Get all the available tags' })
  @ApiBearerAuth('JWT-auth')
  @ApiQuery({
    name: 'searchTerm',
    required: false,
    type: String,
    description: 'Search term for tag name',
  })
  async getAllTags(@Query('searchTerm') searchTerm?: string) {
    const res = await this.contentService.getAllTags(searchTerm);
    return res;
  }

  @RequirePermissions('deleteTopic')
  @Delete('/deletequestiontag/:tagId')
  @ApiOperation({ summary: 'Delete Question Tag' })
  @ApiParam({
    name: 'tagId',
    type: Number,
    description: 'ID of the tag to delete',
  })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'delete_tag',
    resourceType: 'tag',
    permissionName: 'deleteCodingQuestion',
    getResourceName: (result) =>
      result?.data?.name || result?.tag?.name || 'Question Tag',
  })
  async deleteQuestionTag(@Param('tagId') tagId: number) {
    return this.contentService.deleteQuestionTag(tagId);
  }

  @RequirePermissions('viewOpendEnded')
  @Get('/:orgId/openEndedQuestions')
  @ApiOperation({ summary: 'Get all open ended Questions' })
  @ApiQuery({
    name: 'tagId',
    required: false,
    type: Number,
    isArray: true,
    description: 'Filter by tag IDs',
  })
  @ApiQuery({
    name: 'difficulty',
    required: false,
    enum: ['Easy', 'Medium', 'Hard'],
    isArray: true,
    description: 'Filter by difficulty',
  })
  @ApiQuery({
    name: 'searchTerm',
    required: false,
    type: String,
    description: 'Search by question title or content',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    type: Number,
    description: 'Number of records to fetch',
  })
  @ApiQuery({
    name: 'offset',
    required: false,
    type: Number,
    description: 'Number of records to skip',
  })
  @ApiBearerAuth('JWT-auth')
  async getAllOpenEndedQuestions(
    @Param('orgId') orgId: number,
    @Query('tagId') tagId: number[],
    @Query('difficulty')
    difficulty: ('Easy' | 'Medium' | 'Hard') | ('Easy' | 'Medium' | 'Hard')[],
    @Query('searchTerm') searchTerm: string,
    @Query('limit') limit: number,
    @Query('offset') offset: number,
    @Req() req,
  ): Promise<object> {
    const roleName = req.user[0]?.roles;
    const userId = req.user[0]?.id;
    const res = await this.contentService.getAllOpenEndedQuestions(
      roleName,
      tagId,
      difficulty,
      searchTerm,
      limit,
      offset,
      userId,
      orgId,
    );
    return res;
  }

  @RequirePermissions('editOpendEnded')
  @Patch('/:orgId/updateOpenEndedQuestion/:questionId')
  @ApiOperation({ summary: 'Update the open ended question for this module' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_openended',
    resourceType: 'openEndedQuestion',
    displayType: 'the openEnded Coding question for module',
    permissionName: 'editOpendEnded',
    getResourceName: (result, params) =>
      params?.question || result?.data?.question || 'Open Ended Question',
  })
  async updateOpenEndedQuestionForModule(
    @Param('orgId') orgId: number,
    @Body() openEndedQuestions: UpdateOpenEndedDto,
    @Param('questionId') questionId: number,
  ) {
    const res = await this.contentService.updateOpenEndedQuestion(
      questionId,
      openEndedQuestions,
      orgId,
    );
    return res;
  }

  @RequirePermissions('createOpendEnded')
  @Post('/:orgId/createOpenEndedQuestion')
  @ApiOperation({ summary: 'Create a open ended question' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'create_openended',
    resourceType: 'openEndedQuestion',
    displayType: 'an openEnded question',
    permissionName: 'createOpendEnded',
    getResourceName: (result, params) =>
      params?.question || result?.data?.question || 'Open Ended Question',
  })
  async createOpenEndedQuestion(
    @Param('orgId') orgId: number,
    @Body() oEndedQuestions: openEndedDto,
  ) {
    return this.contentService.createOpenEndedQuestions(oEndedQuestions, orgId);
  }

  @RequirePermissions('deleteOpendEnded')
  @Delete('/:orgId/deleteOpenEndedQuestion')
  @ApiOperation({ summary: 'Delete openended question' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'delete_openended',
    resourceType: 'openEndedQuestion',
    displayType: 'the openEnded Coding question',
    permissionName: 'deleteOpendEnded',
    getResourceName: (result, params) =>
      params?.questionText ||
      result?.questionText ||
      result?.data?.question ||
      'Open Ended Question',
  })
  async deleteOpenEndedQuestion(
    @Param('orgId') orgId: number,
    @Body() questionIds: deleteQuestionDto,
    @Req() req,
    @Res() res: Response,
  ) {
    try {
      const result = await this.contentService.deleteOpenEndedQuestion(
        questionIds,
        orgId,
      );
      if (result.status && result.status === 'error') {
        return ErrorResponse.BadRequestException(
          result.message,
          result.code,
        ).send(res);
      }
      // Provide tracking data for interceptor to build descriptive audit logs
      try {
        req['trackingData'] = {
          questionText: result?.questionText || '',
        };
      } catch (e) {
        // ignore if req is not writable
      }
      return new SuccessResponse(result.message, result.code, result).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @Get('/students/assessmentId/:assessmentId')
  @ApiOperation({ summary: 'Get the student of a particular assessment' })
  @ApiBearerAuth('JWT-auth')
  async getStudentsOfAssessment(
    @Param('assessmentId') assessmentId: number,
    @Query('moduleId') moduleId: number,
    @Query('bootcampId') bootcampId: number,
    @Query('chapterId') chapterId: number,
    @Req() req,
  ) {
    return this.contentService.getStudentsOfAssessment(
      assessmentId,
      chapterId,
      moduleId,
      bootcampId,
      req,
    );
  }

  @Get(
    '/startAssessmentForStudent/assessmentOutsourseId/:assessmentOutsourseId/newStart/:newStart',
  )
  @ApiOperation({ summary: 'Start the assessment for a student' })
  @ApiBearerAuth('JWT-auth')
  async startAssessmentForStudent(
    @Req() req,
    @Param('assessmentOutsourseId') assessmentOutsourseId: number,
    @Param('newStart') newStart: boolean,
    @Res() res: Response,
  ): Promise<any> {
    try {
      let [err, success] = await this.contentService.startAssessmentForStudent(
        assessmentOutsourseId,
        newStart,
        req.user[0],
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

  @Get('/assessmentDetailsOfQuiz/:assessmentOutsourseId')
  @ApiOperation({ summary: 'Get the assessment details of the Quiz' })
  @ApiQuery({
    name: 'studentId',
    required: false,
    type: Number,
    description: 'studentId of the assessment',
  })
  @ApiBearerAuth('JWT-auth')
  async getAssessmentDetailsOfQuiz(
    @Param('assessmentOutsourseId') assessmentOutsourseId: number,
    @Req() req,
    @Query('studentId') studentId: number,
    @Res() res: Response,
  ): Promise<any> {
    try {
      let IsAdmin = !studentId ? false : true;
      const userId = studentId || req.user[0].id;

      // Create the `quizConfig` object from the query parameters
      let [err, success] = await this.contentService.getAssessmentDetailsOfQuiz(
        assessmentOutsourseId,
        req.user[0],
        userId,
        IsAdmin,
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

  @Get('/assessmentDetailsOfOpenEnded/:assessmentOutsourseId')
  @ApiOperation({
    summary: 'Get the assessment details of the open Ended questions',
  })
  @ApiQuery({
    name: 'studentId',
    required: false,
    type: Number,
    description: 'studentId of the assessment',
  })
  @ApiBearerAuth('JWT-auth')
  async getAssessmentDetailsOfOpenEnded(
    @Param('assessmentOutsourseId') assessmentOutsourseId: number,
    @Req() req,
    @Query('studentId') userId: number,
  ) {
    if (!userId) {
      userId = req.user[0].id;
    }
    return this.contentService.getAssessmentDetailsOfOpenEnded(
      assessmentOutsourseId,
      userId,
    );
  }

  @Post('/createQuestionType')
  @ApiOperation({ summary: 'Create a Question Type for the form' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'create_question_type',
    resourceType: 'questionType',
    permissionName: 'createQuestionType',
    getResourceName: (result, params) =>
      params?.type || result?.data?.type || 'Question Type',
  })
  async createQuestionType(@Body() questionType: CreateTypeDto) {
    const res = await this.contentService.createQuestionType(questionType);
    return res;
  }

  @Get('/allQuestionType')
  @ApiOperation({ summary: 'Get all the available Question Types' })
  @ApiBearerAuth('JWT-auth')
  async getAllQuestionTypes() {
    const res = await this.contentService.getAllQuestionTypes();
    return res;
  }

  @RequirePermissions('editChapter')
  @Post('/form')
  @ApiOperation({ summary: 'Create a form' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_chapter',
    resourceType: 'chapter',
    permissionName: 'editChapter',
    getResourceName: (result) => {
      return result?.updatedChapter?.[0]?.title || 'Chapter';
    },
    getTrackingContext: (result, params) => ({
      chapterId: result?.chapterId ?? Number(params?.chapterId) ?? null,
      moduleId: result?.moduleId ?? Number(params?.moduleId) ?? null,
      moduleName: result?.moduleName ?? params?.moduleName ?? null,
      bootcampId: result?.bootcampId ?? Number(params?.bootcampId) ?? null,
    }),
  })
  async createFormForModule(
    @Query('chapterId') chapterId: number,
    @Body() formQuestion: formBatchDto,
  ) {
    const res = await this.contentService.createFormForModule(
      chapterId,
      formQuestion,
    );
    return res;
  }

  @Get('/allFormQuestions/:chapterId')
  @ApiOperation({ summary: 'Get all form Questions' })
  @ApiQuery({
    name: 'typeId',
    required: false,
    type: Number,
    description: 'typeId',
  })
  @ApiQuery({
    name: 'searchTerm',
    required: false,
    type: String,
    description: 'Search by name or email',
  })
  @ApiBearerAuth('JWT-auth')
  async getAllFormQuestions(
    @Param('chapterId') chapterId: number,
    @Query('typeId') typeId: number,
    @Query('searchTerm') searchTerm: string,
  ): Promise<object> {
    const res = await this.contentService.getAllFormQuestions(
      chapterId,
      typeId,
      searchTerm,
    );
    return res;
  }

  @RequirePermissions('editChapter')
  @Post('/editform')
  @ApiOperation({ summary: 'Create a form' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_chapter',
    resourceType: 'chapter',
    permissionName: 'editChapter',
    getResourceName: (result) => {
      return result?.updatedChapter?.[0]?.title || 'Chapter';
    },
    getTrackingContext: (result, params) => ({
      chapterId: result?.chapterId ?? Number(params?.chapterId) ?? null,
      moduleId: result?.moduleId ?? Number(params?.moduleId) ?? null,
      moduleName: result?.moduleName ?? params?.moduleName ?? null,
      bootcampId: result?.bootcampId ?? Number(params?.bootcampId) ?? null,
    }),
  })
  async editFormForModule(
    @Query('chapterId') chapterId: number,
    @Body() formQuestions: editFormBatchDto,
  ) {
    const res = await this.contentService.editFormQuestions(
      chapterId,
      formQuestions,
    );
    return res;
  }

  @RequirePermissions('editChapter')
  @Post('/createAndEditForm/:chapterId')
  @ApiOperation({ summary: 'Create a form' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'edit_chapter',
    resourceType: 'chapter',
    permissionName: 'editChapter',
    getResourceName: (result) => {
      return result?.res2?.[0]?.title || 'Chapter';
    },
    getTrackingContext: (result, params) => ({
      chapterId: result?.chapterId ?? Number(params?.chapterId) ?? null,
      moduleId: result?.moduleId ?? Number(params?.moduleId) ?? null,
      moduleName: result?.moduleName ?? params?.moduleName ?? null,
      bootcampId: result?.bootcampId ?? Number(params?.bootcampId) ?? null,
    }),
  })
  async createAndEditForm(
    @Param('chapterId') chapterId: number,
    @Body() formQuestions: CreateAndEditFormBody,
  ) {
    const res = await this.contentService.createAndEditFormQuestions(
      chapterId,
      formQuestions,
    );
    return res;
  }

  @RequirePermissions('viewOpendEnded')
  @Get('/:orgId/GetOpenendedQuestionById/:id')
  @ApiOperation({ summary: 'Get the openended question by id' })
  @ApiBearerAuth('JWT-auth')
  async getOpenendedQuestionDetails(
    @Param('orgId') orgId: number,
    @Param('id') id: number,
    @Res() res,
  ) {
    try {
      let [err, success] =
        await this.contentService.getOpenendedQuestionDetails(id, orgId);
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

  @RequirePermissions('viewCodingQuestion')
  @Get('/:orgId/GetCodingQuestionById/:id')
  @ApiOperation({ summary: 'Get the openended question by id' })
  @ApiBearerAuth('JWT-auth')
  async getCodingQuestionDetails(
    @Param('orgId') orgId: number,
    @Param('id') id: number,
    @Res() res,
  ) {
    try {
      let [err, success] = await this.contentService.getCodingQuestionDetails(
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

  @RequirePermissions('viewMcq')
  @Get('/:orgId/GetQuizQuestionById/:id')
  @ApiOperation({ summary: 'Get the openended question by id' })
  @ApiBearerAuth('JWT-auth')
  async getQuizQuestionDetails(
    @Param('orgId') orgId: number,
    @Param('id') id: number,
    @Res() res,
  ) {
    try {
      let [err, success] = await this.contentService.getQuizQuestionDetails(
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

  @RequirePermissions('viewMcq')
  @Get('/:orgId/quiz/:quizId')
  @ApiOperation({ summary: 'Get all variants by quizId' })
  @ApiBearerAuth('JWT-auth')
  async getAllQuizVariants(
    @Param('orgId') orgId: number,
    @Param('quizId') quizId: number,
    @Res() res,
  ) {
    try {
      const [err, success] = await this.contentService.getAllQuizVariants(
        quizId,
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

  @RequirePermissions('editMcq')
  @Post('/:orgId/quiz/add/variants')
  @ApiOperation({ summary: 'Add variants to a quiz' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'create_quiz_variant',
    resourceType: 'quiz',
    displayType: 'quiz variant',
    permissionName: 'editMcq',
    getResourceName: (result, params) =>
      params?.variantQuestion ||
      result?.data?.[0]?.question ||
      result?.data?.question ||
      'Quiz',
  })
  async addQuizVariants(
    @Param('orgId') orgId: number,
    @Body() addQuizVariantsDto: AddQuizVariantsDto,
    @Req() req,
    @Res() res,
  ) {
    try {
      const firstVariantQuestion =
        addQuizVariantsDto?.variantMCQs?.[0]?.question || '';
      if (firstVariantQuestion) {
        req['trackingData'] = {
          variantQuestion: firstVariantQuestion,
        };
      }

      const [err, success] = await this.contentService.addQuizVariants(
        addQuizVariantsDto,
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

  @RequirePermissions('deleteMcq')
  @Delete('/:orgId/deleteMainQuizOrVariant')
  @ApiOperation({ summary: 'Delete main quiz or variant' })
  @ApiBearerAuth('JWT-auth')
  @TrackAction({
    action: 'delete_quiz',
    resourceType: 'quiz',
    displayType: 'the mcq question',
    permissionName: 'deleteMcq',
    getResourceName: (result, params) =>
      result?.data?.title ||
      result?.data?.name ||
      params?.questionTitle ||
      params?.quizTitle ||
      params?.variantTitle ||
      'Quiz',
  })
  async deleteMainQuizOrVariant(
    @Param('orgId') orgId: number,
    @Body() deleteDto: deleteQuestionOrVariantDto,
    @Req() req,
    @Res() res,
  ) {
    const [err, success] = await this.contentService.deleteQuizOrVariant(
      deleteDto,
      orgId,
    );
    if (err) {
      return ErrorResponse.BadRequestException(
        err.message,
        err.statusCode,
      ).send(res);
    }
    req['trackingData'] = {
      questionTitle: success?.variantTitle || success?.quizTitle,
      quizTitle: success?.quizTitle,
      variantTitle: success?.variantTitle,
    };
    return new SuccessResponse(
      success.message,
      success.statusCode,
      success.data,
    ).send(res);
  }

  @Get('/getCompilerTypes')
  @ApiOperation({ summary: 'Get all compiler types' })
  @ApiBearerAuth('JWT-auth')
  async getCompilerTypes(@Res() res) {
    try {
      return await new SuccessResponse(
        'Compiler types fetched successfully',
        200,
        complairDateTyeps,
      ).send(res);
    } catch (error) {
      return ErrorResponse.BadRequestException(error.message).send(res);
    }
  }

  @RequirePermissions('editChapter')
  @Post('curriculum/upload-pdf')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({ summary: 'Upload a PDF and save its link to a chapter' })
  @ApiQuery({
    name: 'moduleId',
    required: true,
    type: Number,
    description: 'moduleId',
  })
  @ApiQuery({
    name: 'chapterId',
    required: true,
    type: Number,
    description: 'chapterId',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: UpdateChapterDto })
  @UseInterceptors(FileInterceptor('pdf'))
  @TrackAction({
    action: 'edit_chapter',
    resourceType: 'chapter',
    permissionName: 'editChapter',
    getResourceName: (result) => {
      return result?.chapter?.[0]?.title || 'Chapter PDF';
    },
    getTrackingContext: (result, params) => ({
      chapterId: result?.chapterId ?? Number(params?.chapterId) ?? null,
      moduleId: result?.moduleId ?? Number(params?.moduleId) ?? null,
      moduleName: result?.moduleName ?? params?.moduleName ?? null,
      bootcampId: result?.bootcampId ?? Number(params?.bootcampId) ?? null,
    }),
  })
  async uploadPdf(
    @UploadedFile() file: Express.Multer.File,
    @Query('moduleId') moduleId: number,
    @Query('chapterId') chapterId: number,
    @Body() reOrder: UpdateChapterDto,
  ) {
    if (file) {
      let url: string;

      try {
        url = await this.contentService.uploadPdfToS3(
          file.buffer,
          file.originalname,
        );
      } catch (err) {
        if (err instanceof InternalServerErrorException) {
          throw err;
        }
        throw new BadGatewayException('Failed to upload PDF to S3', {
          cause: err as Error,
        });
      }
      if (!url) {
        throw new BadGatewayException('S3 returned an empty URL');
      }
      reOrder.links = [url];
    }
    const res = await this.contentService.editChapter(
      reOrder,
      moduleId,
      chapterId,
    );
    return res;
  }

  @RequirePermissions('editChapter')
  @Post('curriculum/upload-certificate')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary: 'Upload a certificate PDF for a Download Certificate chapter',
  })
  @ApiQuery({
    name: 'moduleId',
    required: true,
    type: Number,
    description: 'moduleId',
  })
  @ApiQuery({
    name: 'chapterId',
    required: true,
    type: Number,
    description: 'chapterId',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: UpdateChapterDto })
  @UseInterceptors(FileInterceptor('pdf'))
  @TrackAction({
    action: 'edit_chapter',
    resourceType: 'chapter',
    permissionName: 'editChapter',
    getResourceName: () => 'Certificate chapter',
    getTrackingContext: (result, params) => ({
      chapterId: result?.chapterId ?? Number(params?.chapterId) ?? null,
      moduleId: Number(params?.moduleId) ?? null,
    }),
  })
  async uploadCertificate(
    @UploadedFile() file: Express.Multer.File,
    @Query('moduleId') moduleId: number,
    @Query('chapterId') chapterId: number,
    @Body('title') chapterTitle?: string,
  ) {
    if (!file) {
      throw new BadRequestException('A PDF file is required');
    }

    try {
      return await this.contentService.uploadCertificateToChapter(
        moduleId,
        chapterId,
        file.buffer,
        file.originalname,
        chapterTitle,
      );
    } catch (err) {
      if (
        err instanceof BadRequestException ||
        err instanceof NotFoundException ||
        err instanceof InternalServerErrorException
      ) {
        throw err;
      }
      throw new BadGatewayException('Failed to upload certificate PDF to S3', {
        cause: err as Error,
      });
    }
  }
  @Get('curriculum/download-certificate/:moduleId')
  @ApiBearerAuth('JWT-auth')
  @ApiOperation({
    summary:
      "Get a download URL for the logged-in student's module certificate, generating it on first request",
  })
  @ApiParam({
    name: 'moduleId',
    required: true,
    type: Number,
    description: 'Module ID',
  })
  async downloadCertificate(
    @Param('moduleId', ParseIntPipe) moduleId: number,
    @Req() req,
  ) {
    return this.contentService.getCertificateForModule(
      moduleId,
      req.user?.[0] || req.user,
    );
  }

  @RequirePermissions('editChapter')
  @Post('curriculum/upload-images')
  @ApiOperation({ summary: 'Upload one or more images to S3' })
  @ApiBearerAuth('JWT-auth')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        images: {
          type: 'array',
          items: { type: 'string', format: 'binary' },
        },
      },
    },
  })
  @UseInterceptors(FilesInterceptor('images', 10))
  async uploadImages(@UploadedFiles() files: Express.Multer.File[]) {
    if (!files || files.length === 0) {
      throw new BadRequestException('No image files provided');
    }

    // 1) upload each buffer, collecting URLs
    const urls = await Promise.all(
      files.map((file) =>
        this.contentService.uploadImageToS3(file.buffer, file.originalname),
      ),
    );

    return { urls };
  }
}
