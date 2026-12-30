import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { SESSIONS_LIST_RANGES, SessionsListRange } from './sessions-list.dto';

/**
 * Status filter values. upcoming, action_needed, completed, no_show (Missed)
 * and cancelled are the session statuses of the table tabs
 * (admin/session-status.ts). scheduled, in_progress, missed and
 * reschedule_pending match the lifecycle state, as before.
 */
export const EXPORT_STATUS_FILTERS = [
  'upcoming',
  'action_needed',
  'no_show',
  'scheduled',
  'in_progress',
  'completed',
  'missed',
  'cancelled',
  'reschedule_pending',
] as const;
export type ExportStatusFilter = (typeof EXPORT_STATUS_FILTERS)[number];

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export const EXPORT_FORMATS = ['json', 'csv'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export class ExportSessionsQueryDto {
  @ApiProperty({
    description: 'Organisation ID (required, also for super admins)',
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  orgId: number;

  @ApiPropertyOptional({ description: 'Only sessions of this course' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  bootcampId?: number;

  @ApiPropertyOptional({
    enum: SESSIONS_LIST_RANGES,
    default: 'today',
    description:
      "Date preset in IST. 'all' with no from/to: every session, no date bound (file name ends in _all-time.csv). Explicit from/to win and stay capped at 366 days.",
  })
  @IsOptional()
  @IsIn(SESSIONS_LIST_RANGES)
  range?: SessionsListRange;

  @ApiPropertyOptional({
    description: 'Only sessions of this mentor (user id)',
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  mentorId?: number;

  @ApiPropertyOptional({ description: 'Only students in this batch' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  batchId?: number;

  @ApiPropertyOptional({ enum: EXPORT_STATUS_FILTERS })
  @IsOptional()
  @IsIn(EXPORT_STATUS_FILTERS)
  status?: ExportStatusFilter;

  @ApiPropertyOptional({
    description:
      'First session day, YYYY-MM-DD in IST, inclusive. Default: 30 days before `to` when only `to` is sent; with neither, the `range` preset (default today). Ignored with `range=all`.',
    example: '2026-09-19',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @ApiPropertyOptional({
    description:
      'Last session day, YYYY-MM-DD in IST, inclusive. Default: `from` when only `from` is sent; with neither, the `range` preset (default today).',
    example: '2026-10-19',
  })
  @IsOptional()
  @Matches(DATE_ONLY, { message: 'to must be YYYY-MM-DD' })
  to?: string;

  @ApiPropertyOptional({
    enum: EXPORT_FORMATS,
    description:
      '`csv`: the file itself (text/csv, Content-Disposition with the file name), written by the server. Default `json` (columns + rows, for the preview).',
  })
  @IsOptional()
  @IsIn(EXPORT_FORMATS)
  format?: ExportFormat;

  @ApiPropertyOptional({
    description:
      'JSON only: return just the first N rows (the preview); `count` is still the total.',
    minimum: 1,
    maximum: 100,
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
