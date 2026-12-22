import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiParam,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';

import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { AdminMentorSessionService } from './admin-mentor-session.service';
import { LiveSessionsQueryDto } from './dto/live-sessions.dto';
import { OverviewQueryDto } from './dto/overview.dto';
import { AdminCancelSessionDto } from './dto/cancel-session.dto';
import { AdminMentorSessionExportService } from './admin-mentor-session-export.service';
import { ExportSessionsQueryDto } from './dto/export-sessions.dto';
import { SessionsListQueryDto } from './dto/sessions-list.dto';
import type { Response } from 'express';
import { CSV_CONTENT_TYPE, attachmentHeader, toCsv } from './export-csv.util';
import { TrackAction } from 'src/trackinglog/decorators/track-action.decorator';
import { TrackActionInterceptor } from 'src/trackinglog/interceptors/track-action.interceptor';

// Do NOT add @SkipOrgCheck() here: orgId must always go through the org guard.
@ApiTags('Admin Mentor Sessions')
@ApiBearerAuth('JWT-auth')
@UseGuards(JwtAuthGuard)
@UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
@Controller('admin/mentor-sessions')
export class AdminMentorSessionController {
  constructor(
    private readonly service: AdminMentorSessionService,
    private readonly exportService: AdminMentorSessionExportService,
  ) {}

  @Get('today')
  @ApiOperation({
    summary:
      'Sessions table (today / course Bookings tab): filter by date range, status tab, search, mentor, batch and has-recording; returns tab counts, credits, status, attendance, ratings, recording and canCancel. Times are IST days.',
  })
  @ApiResponse({
    status: 403,
    description:
      'Other organisation, not an admin, or mentorship off for the course',
  })
  async getDaySessions(@Req() req, @Query() query: SessionsListQueryDto) {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    return this.exportService.getDaySessions(user, query);
  }

  @Get('export')
  @ApiOperation({
    summary:
      'Every mentor session matching the filters (not only the current page). format=csv: the CSV file itself; otherwise JSON rows (limit=N for a preview). Times are IST.',
  })
  @ApiResponse({
    status: 403,
    description:
      'Other organisation, not an admin, or mentorship off for the course',
  })
  async exportSessions(
    @Req() req,
    @Query() query: ExportSessionsQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    if (query.format !== 'csv') {
      return this.exportService.exportSessions(user, query);
    }
    const data = await this.exportService.exportSessions(user, {
      ...query,
      limit: undefined,
    });
    res.setHeader('Content-Type', CSV_CONTENT_TYPE);
    res.setHeader('Content-Disposition', attachmentHeader(data.fileName));
    return toCsv(data.columns, data.sessions as Record<string, unknown>[]);
  }

  @Get('overview')
  @ApiOperation({
    summary:
      "Top of the Mentorship page: mentorship courses (filter chips) and the day's numbers (sessions, live now, need attention, completed, no-shows)",
  })
  @ApiResponse({
    status: 403,
    description:
      'Other organisation, not an admin, or mentorship off for the course',
  })
  @ApiResponse({
    status: 404,
    description: 'Course not found in this organisation',
  })
  async getOverview(@Req() req, @Query() query: OverviewQueryDto) {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    return this.service.getOverview(
      user,
      query.orgId,
      query.bootcampId,
      query.bootcampName,
      query.date,
      query.range,
    );
  }

  @Get('live')
  @ApiOperation({
    summary:
      'Live mentor sessions (10 min before start to 15 min after end) and how many need attention',
  })
  @ApiResponse({
    status: 403,
    description:
      'Other organisation, not an admin, or mentorship off for the course',
  })
  @ApiResponse({
    status: 404,
    description: 'Course not found in this organisation',
  })
  async getLiveSessions(@Req() req, @Query() query: LiveSessionsQueryDto) {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    return this.service.getLiveSessions(
      user,
      query.orgId,
      query.bootcampId,
      query.summary === true,
      query.needsAttention === true,
    );
  }

  @Get('courses/:bootcampId/live')
  @ApiOperation({
    summary:
      'Live mentor sessions for one course (10 min before start to 15 min after end) and how many need attention',
  })
  @ApiParam({
    name: 'bootcampId',
    type: Number,
    description: 'Course ID',
  })
  @ApiResponse({
    status: 403,
    description:
      'Other organisation, not an admin, or mentorship off for the course',
  })
  @ApiResponse({
    status: 404,
    description: 'Course not found in this organisation',
  })
  async getCourseLiveSessions(
    @Req() req,
    @Param('bootcampId', ParseIntPipe) bootcampId: number,
    @Query() query: LiveSessionsQueryDto,
  ) {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    return this.service.getLiveSessions(
      user,
      query.orgId,
      bootcampId,
      query.summary === true,
      query.needsAttention === true,
    );
  }

  @Post(':bookingId/join-link')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'The admin\'s own link into a live mentor session: registers the admin on the Zoom meeting (their name + "(Zuvy admin)") so they skip the registration form and the waiting room. Open from 10 min before start to 15 min after the end. registered: false means Zoom couldn\'t register them and url is the plain join link (the mentor may have to admit them).',
  })
  @ApiResponse({
    status: 200,
    description:
      '{ bookingId, url, registered, joinLink, joinClosesAt, serverTime }',
  })
  @ApiResponse({
    status: 400,
    description: 'Not open yet, ended, cancelled, or no meeting',
  })
  @ApiResponse({
    status: 403,
    description:
      'Not an admin, booking in another organisation, or mentorship off for the course',
  })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  async getAdminJoinLink(
    @Req() req,
    @Param('bookingId', ParseIntPipe) bookingId: number,
  ) {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    return this.service.getAdminJoinLink(user, bookingId);
  }

  @Post('courses/:bootcampId/:bookingId/join-link')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Same as POST /admin/mentor-sessions/:bookingId/join-link, for a session in the selected course.',
  })
  @ApiParam({ name: 'bootcampId', type: Number, description: 'Course ID' })
  @ApiParam({ name: 'bookingId', type: Number, description: 'Booking ID' })
  @ApiResponse({
    status: 200,
    description:
      '{ bookingId, url, registered, joinLink, joinClosesAt, serverTime }',
  })
  @ApiResponse({
    status: 400,
    description: 'Not open yet, ended, cancelled, or no meeting',
  })
  @ApiResponse({
    status: 403,
    description:
      'Not an admin, booking in another organisation, or mentorship off for the course',
  })
  @ApiResponse({
    status: 404,
    description: 'Course or booking not found in this organisation',
  })
  async getCourseAdminJoinLink(
    @Req() req,
    @Param('bootcampId', ParseIntPipe) bootcampId: number,
    @Param('bookingId', ParseIntPipe) bookingId: number,
  ) {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    return this.service.getAdminJoinLink(user, bookingId, bootcampId);
  }

  @Post(':bookingId/cancel')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Ops cancels a mentor session (any time before it ends, including live). Provide who requested it, a cancellation category, and a note of at least 10 characters. Credit goes back; student and mentor are told with the note.',
  })
  @ApiResponse({ status: 200, description: 'Session cancelled' })
  @ApiResponse({
    status: 400,
    description:
      'Missing/invalid cancellation details, note under 10 characters, session already ended, or already cancelled',
  })
  @ApiResponse({
    status: 403,
    description:
      'Not an admin, booking in another organisation, or mentorship off for the course',
  })
  @ApiResponse({ status: 404, description: 'Booking not found' })
  @ApiResponse({
    status: 409,
    description: 'Session was rescheduled while cancelling; reload and retry',
  })
  async cancelSession(
    @Req() req,
    @Param('bookingId', ParseIntPipe) bookingId: number,
    @Body() dto: AdminCancelSessionDto,
  ) {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    return this.service.cancelSession(user, bookingId, dto);
  }

  @Post('courses/:bootcampId/:bookingId/cancel')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'Cancel a mentor session in the selected course (credit is returned; student and mentor are notified)',
  })
  @ApiParam({ name: 'bootcampId', type: Number, description: 'Course ID' })
  @ApiParam({ name: 'bookingId', type: Number, description: 'Booking ID' })
  @ApiResponse({ status: 200, description: 'Session cancelled' })
  @ApiResponse({
    status: 400,
    description:
      'Missing/invalid cancellation details, note under 10 characters, session already ended, or already cancelled',
  })
  @ApiResponse({
    status: 403,
    description:
      'Not an admin, booking in another organisation, or mentorship off for the course',
  })
  @ApiResponse({
    status: 404,
    description: 'Course or booking not found in this organisation',
  })
  @ApiResponse({
    status: 409,
    description: 'Session was rescheduled while cancelling; reload and retry',
  })
  @UsePipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
    }),
  )
  async cancelCourseMentorSession(
    @Req() req,
    @Param('bootcampId', ParseIntPipe) bootcampId: number,
    @Param('bookingId', ParseIntPipe) bookingId: number,
    @Body() dto: AdminCancelSessionDto,
  ) {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    return this.service.cancelSession(user, bookingId, dto, bootcampId);
  }

  @Post('courses/:bootcampId/:bookingId/reschedule/accept')
  @HttpCode(200)
  @UseInterceptors(TrackActionInterceptor)
  @TrackAction({
    action: 'accept_reschedule',
    resourceType: 'mentor_dashboard',
    displayType: 'the mentor session reschedule request of',
    permissionName: 'editMentorDashboard',
    getResourceName: (result) =>
      `${result?.studentName ?? 'a student'} (booking ${result?.bookingId})`,
  })
  @ApiOperation({
    summary:
      'Accept a student’s pending reschedule request in place of the mentor (Admin / Super Admin). Same rules as the mentor’s answer; the student and the mentor are told the Zuvy team accepted it, and the audit log records who did it.',
  })
  @ApiParam({ name: 'bootcampId', type: Number, description: 'Course ID' })
  @ApiParam({ name: 'bookingId', type: Number, description: 'Booking ID' })
  @ApiResponse({ status: 200, description: 'Reschedule accepted' })
  @ApiResponse({
    status: 400,
    description:
      'No pending request, booking cancelled, or too late (the original or proposed time has passed)',
  })
  @ApiResponse({
    status: 403,
    description:
      'Not an admin, booking in another organisation, or mentorship off for the course',
  })
  @ApiResponse({
    status: 404,
    description: 'Booking not found or not in this course',
  })
  async acceptRescheduleForMentor(
    @Req() req,
    @Param('bootcampId', ParseIntPipe) bootcampId: number,
    @Param('bookingId', ParseIntPipe) bookingId: number,
  ) {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    const result = await this.service.answerReschedule(
      user,
      bootcampId,
      bookingId,
      'accept',
    );
    // The audit log falls back to ?orgId= when the token has none (super
    // admin); give it the booking's org so the entry shows on that org's log.
    req.query.orgId ??= String(result.organizationId);
    // Audit log line: "<admin> accepted the mentor session reschedule request
    // of "<student> (booking N)" on behalf of the mentor".
    return { ...result, descriptionSuffix: 'on behalf of the mentor' };
  }

  @Post('courses/:bootcampId/:bookingId/reschedule/decline')
  @HttpCode(200)
  @UseInterceptors(TrackActionInterceptor)
  @TrackAction({
    action: 'decline_reschedule',
    resourceType: 'mentor_dashboard',
    displayType: 'the mentor session reschedule request of',
    permissionName: 'editMentorDashboard',
    getResourceName: (result) =>
      `${result?.studentName ?? 'a student'} (booking ${result?.bookingId})`,
  })
  @ApiOperation({
    summary:
      'Decline a student’s pending reschedule request in place of the mentor (Admin / Super Admin). Same rules as the mentor’s answer; the student and the mentor are told the Zuvy team declined it, and the audit log records who did it.',
  })
  @ApiParam({ name: 'bootcampId', type: Number, description: 'Course ID' })
  @ApiParam({ name: 'bookingId', type: Number, description: 'Booking ID' })
  @ApiResponse({ status: 200, description: 'Reschedule declined' })
  @ApiResponse({
    status: 400,
    description:
      'No pending request, booking cancelled, or too late (the original or proposed time has passed)',
  })
  @ApiResponse({
    status: 403,
    description:
      'Not an admin, booking in another organisation, or mentorship off for the course',
  })
  @ApiResponse({
    status: 404,
    description: 'Booking not found or not in this course',
  })
  async declineRescheduleForMentor(
    @Req() req,
    @Param('bootcampId', ParseIntPipe) bootcampId: number,
    @Param('bookingId', ParseIntPipe) bookingId: number,
  ) {
    const user = Array.isArray(req.user) ? req.user[0] : req.user;
    const result = await this.service.answerReschedule(
      user,
      bootcampId,
      bookingId,
      'decline',
    );
    // The audit log falls back to ?orgId= when the token has none (super
    // admin); give it the booking's org so the entry shows on that org's log.
    req.query.orgId ??= String(result.organizationId);
    // Audit log line: "<admin> accepted the mentor session reschedule request
    // of "<student> (booking N)" on behalf of the mentor".
    return { ...result, descriptionSuffix: 'on behalf of the mentor' };
  }
}
