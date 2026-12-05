import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Req,
  UseGuards,
  Query,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiTags,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
} from '@nestjs/swagger';

import { JwtAuthGuard } from 'src/auth/guards/jwt-auth.guard';
import { SessionService } from './session.service';
import { sessionListOrder } from './session-order';
import { parseListPaging } from '../query-params';

@ApiTags('Mentor Sessions')
@ApiBearerAuth('JWT-auth')
@UseGuards(JwtAuthGuard)
@Controller('mentor-sessions')
export class SessionController {
  constructor(private readonly sessionService: SessionService) {}

  /* ==========================================================================
     STUDENT SESSIONS
  ========================================================================== */

  @ApiOperation({
    summary: 'Get sessions booked by the current student',
  })
  @ApiQuery({
    name: 'filter',
    required: false,
    enum: ['all', 'upcoming', 'ongoing', 'completed', 'cancelled', 'missed'],
  })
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
  @ApiQuery({ name: 'sort', required: false, enum: ['asc', 'desc'] })
  @ApiQuery({
    name: 'sortBy',
    required: false,
    enum: ['booked', 'start'],
    description:
      'booked (default): when the booking was made. start: when the session starts.',
  })
  @Get('my')
  async getMySessions(
    @Req() req,
    @Query('filter') filter?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('sort') sort?: string,
    @Query('sortBy') sortBy?: string,
  ) {
    const order = sessionListOrder(sortBy, sort);
    const page = parseListPaging(limit, offset);
    return this.sessionService.getStudentSessions(
      BigInt(req.user[0].id),
      filter,
      page.limit,
      page.offset,
      order.sort,
      order.sortBy,
    );
  }

  /* ==========================================================================
     MENTOR SESSIONS
  ========================================================================== */

  @ApiOperation({
    summary: 'Get sessions hosted by the current mentor',
  })
  @ApiResponse({
    status: 200,
    description: 'List of mentor sessions',
  })
  @ApiQuery({
    name: 'filter',
    required: false,
    enum: [
      'all',
      'upcoming',
      'ongoing',
      'action-needed',
      'reschedule',
      'completed',
      'missed',
      'cancelled',
    ],
  })
  @ApiQuery({
    name: 'sort',
    required: false,
    enum: ['asc', 'desc'],
  })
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
    name: 'sortBy',
    required: false,
    enum: ['booked', 'start'],
    description:
      'booked (default): when the booking was made. start: when the session starts.',
  })
  @Get('mentor/my')
  async getMentorSessions(
    @Req() req,
    @Query('filter') filter?: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('sort') sort?: string,
    @Query('sortBy') sortBy?: string,
  ) {
    const order = sessionListOrder(sortBy, sort);
    const page = parseListPaging(limit, offset);
    return this.sessionService.getMentorSessions(
      BigInt(req.user[0].id),
      req.user[0].orgId,
      filter,
      page.limit,
      page.offset,
      order.sort,
      order.sortBy,
    );
  }

  /* ==========================================================================
     SESSION DETAIL
  ========================================================================== */

  @ApiOperation({
    summary: 'Get a specific session detail',
  })
  @ApiParam({
    name: 'sessionId',
    type: Number,
  })
  @ApiResponse({
    status: 200,
    description: 'Session detail',
  })
  @Get(':sessionId')
  async getSessionDetail(
    @Req() req,
    @Param('sessionId', ParseIntPipe)
    sessionId: number,
  ) {
    return this.sessionService.getSessionDetail(
      sessionId,
      BigInt(req.user[0].id),
    );
  }
}
