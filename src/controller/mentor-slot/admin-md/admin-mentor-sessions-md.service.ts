import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  EXPORT_COLUMNS,
  courseSessionToExportRow,
  toCsv,
} from '../admin/export-csv.util';
import {
  SQL,
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gte,
  ilike,
  inArray,
  isNotNull,
  lte,
  not,
  or,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import { db } from '../../../db';
import {
  users,
  zuvyBatchEnrollments,
  zuvyBatches,
  zuvyBootcamps,
  zuvyBootcampType,
  zuvyMentorSessionRecordings,
  zuvyMentorSlotAvailability,
  zuvyMentorSlotBooking,
  zuvyMentorSlotManagement,
  zuvyOrganizations,
  zuvyMentorSessionAttendanceIntervals,
  zuvyZoomWebhookEvents,
  zuvyNotifications,
} from '../../../../drizzle/schema';
import {
  AdminMentorSessionsFilterDto,
  AdminMentorSessionsQueryDto,
  AdminMentorsQueryDto,
  MentorSessionAttendanceFilter,
} from './dto/admin-mentor-sessions-query.dto';
import {
  LATE_JOIN_THRESHOLD_MINUTES,
  summarizeBookingAttendance,
} from '../attendance/mentor-session-attendance';
import { CreditService } from '../mentorship-rules/credit.service';
import { MentorshipConfigService } from '../mentorship-rules/mentorship-config.service';
import { CreditState } from '../mentorship-rules/mentorship-rules';
import {
  AdminSessionStatus,
  adminRecordingStatus,
  mentorFeedbackParts,
  sessionStatusIs,
  sessionStatusOf,
  sessionStatusSql,
  statusOfFilter,
} from '../admin/session-status';

/**
 * Status the recording worker sets once the merged video has been uploaded and
 * `drive_link` holds the final URL (RecordingWorkerService upload step).
 */
const RECORDING_FINAL_STATUS = 'COMPLETED';

const studentUser = alias(users, 'student_user');
const mentorUser = alias(users, 'mentor_user');

/**
 * Booking columns every session response needs (list, export, detail). The
 * queries using them join slot availability, slot management, the student's
 * enrolment in the course and both user aliases.
 */
const sessionColumns = {
  status: zuvyMentorSlotBooking.status,
  lifecycleState: zuvyMentorSlotBooking.sessionLifecycleState,
  rescheduleStatus: zuvyMentorSlotBooking.rescheduleStatus,
  rescheduleRequestedAt: zuvyMentorSlotBooking.rescheduleRequestedAt,
  rescheduleReason: zuvyMentorSlotBooking.rescheduleReason,
  // The slot a pending request proposes, by subquery so the queries using
  // sessionColumns need no extra join.
  rescheduleProposedStart: sql<
    Date | string | null
  >`(SELECT ps.slot_start_date_time FROM ${zuvyMentorSlotAvailability} ps WHERE ps.id = ${zuvyMentorSlotBooking.rescheduleProposedSlotId})`,
  rescheduleProposedEnd: sql<
    Date | string | null
  >`(SELECT ps.slot_end_date_time FROM ${zuvyMentorSlotAvailability} ps WHERE ps.id = ${zuvyMentorSlotBooking.rescheduleProposedSlotId})`,
  // Participant join URL. The host start URL (zoomStartUrl) is never sent.
  meetingLink: zuvyMentorSlotBooking.meetingLink,
  // First join times from the Zoom join events, kept on the booking.
  bookingMentorJoinedAt: zuvyMentorSlotBooking.mentorJoinedAt,
  bookingStudentJoinedAt: zuvyMentorSlotBooking.studentJoinedAt,
  joinedAt: zuvyMentorSlotBooking.joinedAt,
  leftAt: zuvyMentorSlotBooking.leftAt,
  bookedAt: zuvyMentorSlotBooking.bookedAt,
  confirmedAt: zuvyMentorSlotBooking.confirmedAt,
  cancelledAt: zuvyMentorSlotBooking.cancelledAt,
  completedAt: zuvyMentorSlotBooking.completedAt,
  cancelledBy: zuvyMentorSlotBooking.cancelledBy,
  cancellationAskedBy: zuvyMentorSlotBooking.cancellationAskedBy,
  cancellationCategory: zuvyMentorSlotBooking.cancellationCategory,
  cancellationReason: zuvyMentorSlotBooking.cancellationReason,
  mentorRating: zuvyMentorSlotBooking.mentorRating,
  studentRating: zuvyMentorSlotBooking.studentRating,
  mentorFeedback: zuvyMentorSlotBooking.mentorFeedback,
  studentFeedback: zuvyMentorSlotBooking.studentFeedback,
  // Internal only — used to derive participant attendance.
  isZoomMeet: zuvyMentorSlotBooking.isZoomMeet,
  zoomMeetingId: zuvyMentorSlotBooking.zoomMeetingId,
  // Removed from the course: no enrolment in it, dropped out, or the user
  // is gone. The booking itself is always kept.
  studentRemoved: sql<boolean>`(${studentUser.id} IS NULL OR ${zuvyBatchEnrollments.id} IS NULL OR COALESCE(${zuvyBatchEnrollments.status}, 'active') = 'dropout')`,
  // Mentor profile no longer active, or the user is gone.
  mentorRemoved: sql<boolean>`(${mentorUser.id} IS NULL OR COALESCE(${zuvyMentorSlotManagement.status}, 'active') <> 'active')`,
};

/** A join link we can show: Zoom/Meet saves 'N/A' when there was none. */
const joinLink = (link: string | null | undefined) =>
  link && /^https?:\/\//i.test(link) ? link : null;

const toDate = (v: Date | string | null | undefined) =>
  v ? new Date(v) : null;

/** The session's best recording: the finished upload, else the latest row. */
function pickRecording(
  rows: Array<{ status: string | null; driveLink: string | null }>,
): { status: string | null; url: string | null } | null {
  const ready = rows.find(
    (r) => r.status === RECORDING_FINAL_STATUS && !!r.driveLink,
  );
  const best = ready ?? rows[0];
  return best ? { status: best.status, url: best.driveLink } : null;
}

/** Notification types that record a reschedule step, and their event name. */
const RESCHEDULE_EVENTS: Record<string, string> = {
  RESCHEDULE_REQUEST: 'RESCHEDULE_REQUESTED',
  RESCHEDULE_ACCEPTED: 'RESCHEDULE_ACCEPTED',
  RESCHEDULE_DECLINED: 'RESCHEDULE_DECLINED',
  RESCHEDULE_EXPIRED: 'RESCHEDULE_EXPIRED',
};

interface AdminRequester {
  id: number | string;
  roles?: string[];
  orgId?: number | string | null;
}

@Injectable()
export class AdminMentorSessionsService {
  private readonly logger = new Logger(AdminMentorSessionsService.name);

  constructor(
    private readonly creditService: CreditService,
    private readonly mentorshipConfig: MentorshipConfigService,
  ) {}

  /* ==========================================================================
     ORG ACCESS RESOLUTION
  ========================================================================== */

  /**
   * Returns the organisation the requester may query, or `null` for an
   * unrestricted Super Admin view across all organisations.
   */
  private async resolveOrganizationScope(
    user: AdminRequester,
    requestedOrgId?: number,
  ): Promise<number | null> {
    const roles = new Set(Array.isArray(user?.roles) ? user.roles : []);

    if (roles.has('super_admin')) {
      if (!requestedOrgId) return null;

      const [org] = await db
        .select({ id: zuvyOrganizations.id })
        .from(zuvyOrganizations)
        .where(eq(zuvyOrganizations.id, requestedOrgId))
        .limit(1);

      if (!org) throw new NotFoundException('Organization not found');
      return requestedOrgId;
    }

    // Roles on the JWT user are resolved for the token's org, so an org admin
    // is only trusted for that org — never for an arbitrary orgId.
    const userOrgId = Number(user.orgId);
    if (!Number.isInteger(userOrgId) || userOrgId <= 0) {
      throw new ForbiddenException('Organization context missing');
    }

    if (requestedOrgId && requestedOrgId !== userOrgId) {
      throw new ForbiddenException(
        'You do not have permission to view sessions of this organization.',
      );
    }

    return userOrgId;
  }

  /** Uses the same bootcamp setting that guards mentorship session details. */
  private async assertMentorshipEnabled(bootcampId: number | null | undefined) {
    const enabled =
      bootcampId === null || bootcampId === undefined
        ? undefined
        : (
            await db
              .select({ one: sql<number>`1` })
              .from(zuvyBootcampType)
              .where(
                and(
                  eq(zuvyBootcampType.bootcampId, bootcampId),
                  eq(zuvyBootcampType.mentorshipEnabled, true),
                ),
              )
              .limit(1)
          )[0];

    if (!enabled) {
      throw new ForbiddenException('Mentorship is not enabled for this course');
    }
  }

  private isOrgAdmin(user: AdminRequester): boolean {
    const roles = new Set(Array.isArray(user?.roles) ? user.roles : []);
    return roles.has('super_admin') || roles.has('admin');
  }

  private isOps(user: AdminRequester): boolean {
    const roles = new Set(Array.isArray(user?.roles) ? user.roles : []);
    return roles.has('ops');
  }

  /**
   * Who may see a course's mentorship (product rule, 4 Dec 2026):
   *  - Admin / Super Admin: always, once mentorship is on for the course.
   *  - Ops: only for a course of their own organisation whose "View
   *    Mentorship" setting (zuvy_bootcamp_type.view_mentorship) is on, and
   *    must always name the course.
   *  - Any other role: never (a per-course permission grant doesn't count).
   * Mentorship must be enabled for the course in every case.
   */
  private async assertMentorshipAccess(
    user: AdminRequester,
    orgId: number | null,
    bootcampId: number | null | undefined,
  ) {
    const isOrgAdmin = this.isOrgAdmin(user);
    if (!isOrgAdmin && !bootcampId) {
      throw new ForbiddenException(
        'Select a course to view mentorship sessions.',
      );
    }

    await this.assertMentorshipEnabled(bootcampId);
    if (isOrgAdmin) return;

    if (
      !this.isOps(user) ||
      !(await this.courseViewMentorshipOn(orgId, bootcampId as number))
    ) {
      throw new ForbiddenException(
        'You do not have permission to view mentorship for this course.',
      );
    }
  }

  /**
   * Whether the course belongs to the organisation and its "View Mentorship"
   * setting is on.
   */
  private async courseViewMentorshipOn(
    orgId: number | null,
    bootcampId: number,
  ): Promise<boolean> {
    if (orgId === null) return false;
    const [row] = await db
      .select({ one: sql<number>`1` })
      .from(zuvyBootcamps)
      .innerJoin(
        zuvyBootcampType,
        eq(zuvyBootcampType.bootcampId, zuvyBootcamps.id),
      )
      .where(
        and(
          eq(zuvyBootcamps.id, bootcampId),
          eq(zuvyBootcamps.organizationId, orgId),
          eq(zuvyBootcampType.viewMentorship, true),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  /* ==========================================================================
     SHARED FILTERS
  ========================================================================== */

  /**
   * Org scope + WHERE clause shared by the listing and metrics endpoints, so
   * both always match the same bookings. Callers must join slot availability,
   * slot management, batch enrollment and the student/mentor user aliases
   * whenever the corresponding filter is set.
   */
  private async buildSessionsWhere(
    user: AdminRequester,
    query: AdminMentorSessionsFilterDto,
  ): Promise<SQL | undefined> {
    const orgId = await this.resolveOrganizationScope(user, query.orgId);

    // Without a requested course, this endpoint can intentionally span
    // multiple bootcamps for admins, so do not let one disabled course block
    // others. Non-admin roles must always select a permitted course.
    if (query.bootcampId || !this.isOrgAdmin(user)) {
      await this.assertMentorshipAccess(user, orgId, query.bootcampId);
    }

    const conditions: SQL[] = [];

    if (orgId !== null) {
      conditions.push(eq(zuvyMentorSlotBooking.organizationId, orgId));
    }
    if (query.mentorId) {
      conditions.push(
        eq(zuvyMentorSlotBooking.mentorUserId, BigInt(query.mentorId)),
      );
    }
    if (query.status) {
      // upcoming | action_needed | completed | no_show (missed) | cancelled,
      // the same status as each row's sessionStatus. Any other value is the
      // raw booking status, as before.
      const status = statusOfFilter(query.status);
      conditions.push(
        status
          ? sessionStatusIs(status)
          : eq(zuvyMentorSlotBooking.status, query.status),
      );
    }
    if (query.lifecycleState) {
      conditions.push(
        eq(zuvyMentorSlotBooking.sessionLifecycleState, query.lifecycleState),
      );
    }
    if (query.from) {
      conditions.push(
        gte(zuvyMentorSlotAvailability.slotStartDateTime, new Date(query.from)),
      );
    }
    if (query.to) {
      conditions.push(
        lte(zuvyMentorSlotAvailability.slotStartDateTime, new Date(query.to)),
      );
    }
    if (query.bootcampId) {
      conditions.push(
        eq(zuvyMentorSlotManagement.bootcampId, query.bootcampId),
      );
    }
    if (query.batchId) {
      conditions.push(eq(zuvyBatchEnrollments.batchId, query.batchId));
    }
    if (query.search) {
      const pattern = `%${query.search.replace(/[\\%_]/g, '\\$&')}%`;
      conditions.push(
        or(
          ilike(studentUser.name, pattern),
          ilike(studentUser.email, pattern),
          ilike(mentorUser.name, pattern),
          ilike(mentorUser.email, pattern),
        ),
      );
    }
    if (query.hasRecording !== undefined) {
      const finalRecordingExists = exists(
        db
          .select({ one: sql`1` })
          .from(zuvyMentorSessionRecordings)
          .where(
            and(
              eq(
                zuvyMentorSessionRecordings.mentorBookingId,
                zuvyMentorSlotBooking.id,
              ),
              eq(zuvyMentorSessionRecordings.status, RECORDING_FINAL_STATUS),
              isNotNull(zuvyMentorSessionRecordings.driveLink),
            ),
          ),
      );
      conditions.push(
        query.hasRecording ? finalRecordingExists : not(finalRecordingExists),
      );
    }

    if (query.attendanceStatus) {
      conditions.push(this.buildAttendanceFilter(query.attendanceStatus));
    }

    return conditions.length ? and(...conditions) : undefined;
  }

  /* ==========================================================================
     MENTOR FILTER OPTIONS
  ========================================================================== */

  /**
   * Returns mentors from their organisation-level mentor-management mapping.
   * This is deliberately not derived from roles or bookings: a mentor can have
   * a valid assignment before receiving a booking, and historical assignments
   * must remain selectable. The mapping is unique per mentor + organisation,
   * so it cannot produce duplicate mentors.
   */
  async listAllMentors(user: AdminRequester, query: AdminMentorsQueryDto) {
    const orgId = await this.resolveOrganizationScope(user, query.orgId);

    // orgId is mandatory in this endpoint's DTO. Keep this defensive check so
    // a future DTO change cannot accidentally expose a cross-org dropdown.
    if (orgId === null) {
      throw new ForbiddenException('Organization context missing');
    }

    if (query.bootcampId || !this.isOrgAdmin(user)) {
      await this.assertMentorshipAccess(user, orgId, query.bootcampId);
    }

    const conditions: SQL[] = [
      eq(zuvyMentorSlotManagement.organizationId, orgId),
    ];
    if (query.bootcampId) {
      conditions.push(
        eq(zuvyMentorSlotManagement.bootcampId, query.bootcampId),
      );
    }

    const mentors = await db
      .select({
        id: zuvyMentorSlotManagement.mentorUserId,
        name: users.name,
        email: users.email,
      })
      .from(zuvyMentorSlotManagement)
      // Keep the management row as the source of truth. A left join avoids
      // discarding historical mappings because of a missing user projection.
      .leftJoin(users, eq(users.id, zuvyMentorSlotManagement.mentorUserId))
      .where(and(...conditions))
      .orderBy(asc(users.name), asc(zuvyMentorSlotManagement.mentorUserId));

    return {
      status: 'success',
      data: mentors.map((mentor) => ({
        id: Number(mentor.id),
        name: mentor.name,
        email: mentor.email,
      })),
    };
  }

  /* ==========================================================================
     LIST SESSIONS
  ========================================================================== */

  async listMentorSessions(
    user: AdminRequester,
    query: AdminMentorSessionsQueryDto,
  ) {
    const limit = query.limit ?? 10;
    const offset = query.offset ?? 0;

    const { data, total } = await this.getSessionsData(user, query, {
      limit,
      offset,
    });

    return { status: 'success', data, total, limit, offset };
  }

  /** Shared listing/export query and response enrichment. */
  private async getSessionsData(
    user: AdminRequester,
    query: AdminMentorSessionsFilterDto,
    pagination?: { limit: number; offset: number },
  ) {
    const limit = pagination?.limit;
    const offset = pagination?.offset;

    const where = await this.buildSessionsWhere(user, query);

    // Every join below is many-to-one (enrollments are unique per
    // user+bootcamp, metrics unique per user), so rows never multiply and
    // COUNT(*) equals the number of matching bookings.
    const needsMgmt = Boolean(query.bootcampId || query.batchId);
    const needsSlot = Boolean(
      query.from ||
      query.to ||
      needsMgmt ||
      query.attendanceStatus === 'SCHEDULED' ||
      query.attendanceStatus === 'JOINED_LATE',
    );
    const needsEnrollment = Boolean(query.batchId);
    const needsUsers = Boolean(query.search);

    let countQuery = db
      .select({ total: count() })
      .from(zuvyMentorSlotBooking)
      .$dynamic();

    if (needsSlot) {
      countQuery = countQuery.leftJoin(
        zuvyMentorSlotAvailability,
        eq(
          zuvyMentorSlotAvailability.id,
          zuvyMentorSlotBooking.slotAvailabilityId,
        ),
      );
    }
    if (needsMgmt) {
      countQuery = countQuery.leftJoin(
        zuvyMentorSlotManagement,
        eq(
          zuvyMentorSlotManagement.id,
          zuvyMentorSlotAvailability.mentorSlotManagementId,
        ),
      );
    }
    if (needsEnrollment) {
      countQuery = countQuery.leftJoin(
        zuvyBatchEnrollments,
        and(
          eq(zuvyBatchEnrollments.userId, zuvyMentorSlotBooking.studentUserId),
          eq(
            zuvyBatchEnrollments.bootcampId,
            zuvyMentorSlotManagement.bootcampId,
          ),
        ),
      );
    }
    if (needsUsers) {
      countQuery = countQuery
        .leftJoin(
          studentUser,
          eq(studentUser.id, zuvyMentorSlotBooking.studentUserId),
        )
        .leftJoin(
          mentorUser,
          eq(mentorUser.id, zuvyMentorSlotBooking.mentorUserId),
        );
    }

    let pageQuery = db
      .select({
        bookingId: zuvyMentorSlotBooking.id,
        courseName: zuvyBootcamps.name,
        batchName: zuvyBatches.name,
        mentorId: zuvyMentorSlotBooking.mentorUserId,
        mentorName: mentorUser.name,
        mentorEmail: mentorUser.email,
        studentId: zuvyMentorSlotBooking.studentUserId,
        studentName: studentUser.name,
        studentEmail: studentUser.email,
        slotStart: zuvyMentorSlotAvailability.slotStartDateTime,
        slotEnd: zuvyMentorSlotAvailability.slotEndDateTime,
        status: zuvyMentorSlotBooking.status,
        lifecycleState: zuvyMentorSlotBooking.sessionLifecycleState,
        ...sessionColumns,
      })
      .from(zuvyMentorSlotBooking)
      .leftJoin(
        zuvyMentorSlotAvailability,
        eq(
          zuvyMentorSlotAvailability.id,
          zuvyMentorSlotBooking.slotAvailabilityId,
        ),
      )
      .leftJoin(
        zuvyMentorSlotManagement,
        eq(
          zuvyMentorSlotManagement.id,
          zuvyMentorSlotAvailability.mentorSlotManagementId,
        ),
      )
      .leftJoin(
        zuvyBootcamps,
        eq(zuvyBootcamps.id, zuvyMentorSlotManagement.bootcampId),
      )
      .leftJoin(
        zuvyBatchEnrollments,
        and(
          eq(zuvyBatchEnrollments.userId, zuvyMentorSlotBooking.studentUserId),
          eq(
            zuvyBatchEnrollments.bootcampId,
            zuvyMentorSlotManagement.bootcampId,
          ),
        ),
      )
      .leftJoin(zuvyBatches, eq(zuvyBatches.id, zuvyBatchEnrollments.batchId))
      .leftJoin(
        studentUser,
        eq(studentUser.id, zuvyMentorSlotBooking.studentUserId),
      )
      .leftJoin(
        mentorUser,
        eq(mentorUser.id, zuvyMentorSlotBooking.mentorUserId),
      )
      .where(where)
      .orderBy(
        desc(zuvyMentorSlotAvailability.slotStartDateTime),
        desc(zuvyMentorSlotBooking.id),
      )
      .$dynamic();

    if (limit !== undefined) {
      pageQuery = pageQuery.limit(limit).offset(offset ?? 0);
    }

    const [rows, [{ total }]] = await Promise.all([
      pageQuery,
      countQuery.where(where),
    ]);

    const now = new Date();

    const [recordingsByBooking, attendanceByBooking, creditsByStudent] =
      await Promise.all([
        this.getRecordingsForBookings(rows.map((row) => row.bookingId)),
        this.getParticipantAttendanceForBookings(rows, now),
        this.getCreditsForStudents(
          rows.map((row) => row.studentId),
          now,
        ),
      ]);

    const data = rows.map((row) =>
      this.presentSession(
        row,
        {
          recording: recordingsByBooking.get(row.bookingId) ?? null,
          attendance: attendanceByBooking.get(row.bookingId),
          credit: creditsByStudent.get(String(row.studentId)),
        },
        now,
      ),
    );

    return { data, total: Number(total) };
  }

  async exportSessionsData(
    user: AdminRequester,
    query: AdminMentorSessionsFilterDto,
  ) {
    const { data } = await this.getSessionsData(user, query);
    return {
      status: 'success',
      data,
      total: data.length,
      limit: data.length,
      offset: 0,
    };
  }

  /**
   * The course "Download CSV" file, written here so the browser downloads a
   * file instead of loading every session. Same columns, IST times and
   * labels as the organisation export (EXPORT_COLUMNS).
   */
  async exportSessionsCsv(
    user: AdminRequester,
    query: AdminMentorSessionsFilterDto,
  ): Promise<{ fileName: string; csv: string }> {
    const { data } = await this.getSessionsData(user, query);
    const course = (data[0] as any)?.courseName as string | undefined;
    const slug = (course || `course-${query.bootcampId ?? 'all'}`)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    return {
      fileName: `mentorship-sessions_${slug || 'course'}.csv`,
      csv: toCsv(EXPORT_COLUMNS, data.map(courseSessionToExportRow)),
    };
  }

  /* ==========================================================================
     METRICS
  ========================================================================== */

  /**
   * Aggregate metrics over every booking the listing API would return for the
   * same filters (no pagination), in a single SQL aggregate. Uses the
   * listing's many-to-one joins only, so each booking is counted once.
   */
  async getMentorSessionMetrics(
    user: AdminRequester,
    query: AdminMentorSessionsFilterDto,
  ) {
    const where = await this.buildSessionsWhere(user, query);
    const booking = zuvyMentorSlotBooking;
    const isCancelled = sql`(COALESCE(${booking.status}, '') = 'cancelled' OR COALESCE(${booking.sessionLifecycleState}, '') = 'CANCELLED')`;
    const notCancelled = sql`NOT ${isCancelled}`;
    // Reuses the listing's attendance filter: requires a verified meeting.ended
    // webhook, so nobody is marked absent before the meeting has really ended.
    const studentNoShow = and(
      notCancelled,
      this.buildAttendanceFilter('STUDENT_NO_SHOW'),
    );
    const mentorNoShow = and(
      notCancelled,
      this.buildAttendanceFilter('MENTOR_NO_SHOW'),
    );

    const statusCount = (s: AdminSessionStatus) =>
      sql<number>`COUNT(*) FILTER (WHERE ${sessionStatusSql} = ${s})`;

    const [row] = await db
      .select({
        totalSessions: count(),
        // The six C1 cards. Each equals the table total for the matching
        // status filter (same sessionStatus rules).
        upcomingSessions: statusCount('upcoming'),
        actionNeededSessions: statusCount('action_needed'),
        noShowSessions: statusCount('missed'),
        // "Avg rating (from students)": the students' rating of the mentor.
        averageRating: sql<
          string | null
        >`ROUND(AVG(${booking.studentRating})::numeric, 2)`,
        completedSessions: sql<number>`COUNT(*) FILTER (WHERE ${booking.sessionLifecycleState} = 'COMPLETED' AND ${notCancelled})`,
        cancelledSessions: sql<number>`COUNT(*) FILTER (WHERE ${isCancelled})`,
        scheduledSessions: sql<number>`COUNT(*) FILTER (WHERE ${booking.sessionLifecycleState} = 'SCHEDULED' AND ${notCancelled})`,
        studentNoShows: sql<number>`COUNT(*) FILTER (WHERE ${studentNoShow})`,
        mentorNoShows: sql<number>`COUNT(*) FILTER (WHERE ${mentorNoShow})`,
        viewMentorship: sql<boolean>`COALESCE(BOOL_OR(${zuvyBootcampType.viewMentorship}), false)`,
        // AVG ignores NULL ratings.
        averageMentorRating: sql<
          string | null
        >`ROUND(AVG(${booking.mentorRating})::numeric, 2)`,
        averageStudentRating: sql<
          string | null
        >`ROUND(AVG(${booking.studentRating})::numeric, 2)`,
      })
      .from(booking)
      .leftJoin(
        zuvyMentorSlotAvailability,
        eq(zuvyMentorSlotAvailability.id, booking.slotAvailabilityId),
      )
      .leftJoin(
        zuvyMentorSlotManagement,
        eq(
          zuvyMentorSlotManagement.id,
          zuvyMentorSlotAvailability.mentorSlotManagementId,
        ),
      )
      .leftJoin(
        zuvyBootcampType,
        eq(zuvyBootcampType.bootcampId, zuvyMentorSlotManagement.bootcampId),
      )
      .leftJoin(
        zuvyBatchEnrollments,
        and(
          eq(zuvyBatchEnrollments.userId, booking.studentUserId),
          eq(
            zuvyBatchEnrollments.bootcampId,
            zuvyMentorSlotManagement.bootcampId,
          ),
        ),
      )
      .leftJoin(studentUser, eq(studentUser.id, booking.studentUserId))
      .leftJoin(mentorUser, eq(mentorUser.id, booking.mentorUserId))
      .where(where);

    const toAvg = (v: string | null) => (v === null ? null : Number(v));

    // For one course, its own "View Mentorship" setting, so a course with no
    // bookings (yet, or in the chosen dates) still reports it; the client
    // shows the tab to Ops only when this is true.
    let viewMentorship = Boolean(row.viewMentorship);
    if (query.bootcampId) {
      const [setting] = await db
        .select({ viewMentorship: zuvyBootcampType.viewMentorship })
        .from(zuvyBootcampType)
        .where(eq(zuvyBootcampType.bootcampId, query.bootcampId))
        .limit(1);
      viewMentorship = setting?.viewMentorship === true;
    }

    return {
      status: 'success',
      data: {
        totalSessions: Number(row.totalSessions),
        upcomingSessions: Number(row.upcomingSessions),
        actionNeededSessions: Number(row.actionNeededSessions),
        noShowSessions: Number(row.noShowSessions),
        averageRating: toAvg(row.averageRating),
        completedSessions: Number(row.completedSessions),
        cancelledSessions: Number(row.cancelledSessions),
        scheduledSessions: Number(row.scheduledSessions),
        studentNoShows: Number(row.studentNoShows),
        mentorNoShows: Number(row.mentorNoShows),
        averageMentorRating: toAvg(row.averageMentorRating),
        averageStudentRating: toAvg(row.averageStudentRating),
        viewMentorship,
      },
    };
  }

  /* ==========================================================================
     SESSION DETAIL
  ========================================================================== */

  async getMentorSessionBookingDetails(
    user: AdminRequester,
    bookingId: number,
  ) {
    const orgId = await this.resolveOrganizationScope(user);
    const [row] = await db
      .select({
        bookingId: zuvyMentorSlotBooking.id,
        courseName: zuvyBootcamps.name,
        batchName: zuvyBatches.name,
        bootcampId: zuvyMentorSlotManagement.bootcampId,
        mentorId: zuvyMentorSlotBooking.mentorUserId,
        mentorName: mentorUser.name,
        mentorEmail: mentorUser.email,
        studentId: zuvyMentorSlotBooking.studentUserId,
        studentName: studentUser.name,
        studentEmail: studentUser.email,
        slotStart: zuvyMentorSlotAvailability.slotStartDateTime,
        slotEnd: zuvyMentorSlotAvailability.slotEndDateTime,
        ...sessionColumns,
      })
      .from(zuvyMentorSlotBooking)
      .leftJoin(
        zuvyMentorSlotAvailability,
        eq(
          zuvyMentorSlotAvailability.id,
          zuvyMentorSlotBooking.slotAvailabilityId,
        ),
      )
      .leftJoin(
        zuvyMentorSlotManagement,
        eq(
          zuvyMentorSlotManagement.id,
          zuvyMentorSlotAvailability.mentorSlotManagementId,
        ),
      )
      .leftJoin(
        zuvyBootcamps,
        eq(zuvyBootcamps.id, zuvyMentorSlotManagement.bootcampId),
      )
      .leftJoin(
        zuvyBatchEnrollments,
        and(
          eq(zuvyBatchEnrollments.userId, zuvyMentorSlotBooking.studentUserId),
          eq(
            zuvyBatchEnrollments.bootcampId,
            zuvyMentorSlotManagement.bootcampId,
          ),
        ),
      )
      .leftJoin(zuvyBatches, eq(zuvyBatches.id, zuvyBatchEnrollments.batchId))
      .leftJoin(
        studentUser,
        eq(studentUser.id, zuvyMentorSlotBooking.studentUserId),
      )
      .leftJoin(
        mentorUser,
        eq(mentorUser.id, zuvyMentorSlotBooking.mentorUserId),
      )
      .where(
        and(
          eq(zuvyMentorSlotBooking.id, bookingId),
          orgId === null
            ? undefined
            : eq(zuvyMentorSlotBooking.organizationId, orgId),
        ),
      )
      .limit(1);

    if (!row) throw new NotFoundException('Booking not found');

    await this.assertMentorshipAccess(user, orgId, row.bootcampId);

    const now = new Date();
    const [
      attendanceByBooking,
      recordings,
      intervals,
      meetingEvents,
      creditsByStudent,
      rescheduleEvents,
    ] = await Promise.all([
      this.getParticipantAttendanceForBookings([row], now),
      db
        .select({
          id: zuvyMentorSessionRecordings.id,
          zoomMeetingId: zuvyMentorSessionRecordings.zoomMeetingId,
          zoomMeetingUuid: zuvyMentorSessionRecordings.zoomMeetingUuid,
          zoomRecordingId: zuvyMentorSessionRecordings.zoomRecordingId,
          status: zuvyMentorSessionRecordings.status,
          driveLink: zuvyMentorSessionRecordings.driveLink,
          recordingStart: zuvyMentorSessionRecordings.recordingStart,
          recordingEnd: zuvyMentorSessionRecordings.recordingEnd,
          isFinalMerged: zuvyMentorSessionRecordings.isFinalMerged,
          segmentsCount: zuvyMentorSessionRecordings.segmentsCount,
          createdAt: zuvyMentorSessionRecordings.createdAt,
          updatedAt: zuvyMentorSessionRecordings.updatedAt,
        })
        .from(zuvyMentorSessionRecordings)
        .where(eq(zuvyMentorSessionRecordings.mentorBookingId, bookingId))
        .orderBy(desc(zuvyMentorSessionRecordings.createdAt)),
      db
        .select({
          participantRole: zuvyMentorSessionAttendanceIntervals.participantRole,
          joinedAt: zuvyMentorSessionAttendanceIntervals.joinedAt,
          leftAt: zuvyMentorSessionAttendanceIntervals.leftAt,
        })
        .from(zuvyMentorSessionAttendanceIntervals)
        .where(
          and(
            eq(zuvyMentorSessionAttendanceIntervals.bookingId, bookingId),
            inArray(zuvyMentorSessionAttendanceIntervals.participantRole, [
              'STUDENT',
              'MENTOR',
            ]),
          ),
        ),
      row.zoomMeetingId
        ? db
            .select({
              eventType: zuvyZoomWebhookEvents.eventType,
              timestamp: sql<Date>`COALESCE((${zuvyZoomWebhookEvents.payload}->'payload'->'object'->>'start_time')::timestamptz, (${zuvyZoomWebhookEvents.payload}->'payload'->'object'->>'end_time')::timestamptz, ${zuvyZoomWebhookEvents.receivedAt})`,
            })
            .from(zuvyZoomWebhookEvents)
            .where(
              and(
                eq(zuvyZoomWebhookEvents.meetingId, row.zoomMeetingId),
                eq(zuvyZoomWebhookEvents.processingStatus, 'PROCESSED'),
                inArray(zuvyZoomWebhookEvents.eventType, [
                  'meeting.started',
                  'meeting.ended',
                ]),
              ),
            )
        : Promise.resolve([]),
      this.getCreditsForStudents([row.studentId], now),
      this.getRescheduleEvents(bookingId),
    ]);

    const session = this.presentSession(
      row,
      {
        recording: pickRecording(recordings),
        attendance: attendanceByBooking.get(bookingId),
        credit: creditsByStudent.get(String(row.studentId)),
      },
      now,
    );

    const timeline = [
      row.bookedAt && { event: 'BOOKED', timestamp: row.bookedAt },
      row.confirmedAt && { event: 'CONFIRMED', timestamp: row.confirmedAt },
      // Every reschedule step, from the booking's notifications (the booking
      // row keeps only the latest state). A request still waiting has no
      // notification yet if it failed to send, so the row fills that in.
      ...rescheduleEvents,
      row.rescheduleRequestedAt &&
        !rescheduleEvents.some((e) => e.event === 'RESCHEDULE_REQUESTED') && {
          event: 'RESCHEDULE_REQUESTED',
          timestamp: row.rescheduleRequestedAt,
        },
      ...intervals.flatMap((interval) => [
        // A leave stored before its join arrived has no join time yet.
        interval.joinedAt && {
          event: `${interval.participantRole}_JOINED`,
          timestamp: interval.joinedAt,
        },
        interval.leftAt && {
          event: `${interval.participantRole}_LEFT`,
          timestamp: interval.leftAt,
        },
      ]),
      ...meetingEvents.map((event) => ({
        event:
          event.eventType === 'meeting.started'
            ? 'MEETING_STARTED'
            : 'MEETING_ENDED',
        timestamp: event.timestamp,
      })),
      // Only once Zoom says the meeting ended (status ABSENT).
      session.mentorAttendance?.status === 'ABSENT' &&
        row.slotEnd && {
          event: 'MENTOR_DID_NOT_JOIN',
          timestamp: row.slotEnd,
        },
      session.studentAttendance?.status === 'ABSENT' &&
        row.slotEnd && {
          event: 'STUDENT_DID_NOT_JOIN',
          timestamp: row.slotEnd,
        },
      row.completedAt && { event: 'COMPLETED', timestamp: row.completedAt },
      row.cancelledAt && {
        event: 'CANCELLED',
        timestamp: row.cancelledAt,
        metadata: {
          // student | mentor | admin ("Cancelled by Ops" on screen)
          cancelledBy: row.cancelledBy,
          askedBy: row.cancellationAskedBy ?? null,
          category: row.cancellationCategory ?? null,
          reason: row.cancellationReason,
        },
      },
      // A student never loses a credit when a session is cancelled.
      row.cancelledAt && {
        event: 'CREDIT_RETURNED',
        timestamp: row.cancelledAt,
      },
    ]
      .filter(Boolean)
      .sort(
        (a, b) =>
          new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime(),
      );

    return {
      status: 'success',
      data: {
        ...session,
        timeline,
        recordings,
      },
    };
  }

  /* ==========================================================================
     HELPERS
  ========================================================================== */

  /**
   * SQL condition for the attendance filter, evaluated per booking with
   * correlated EXISTS subqueries (no joins, so rows never multiply and the
   * filter applies before LIMIT/OFFSET and COUNT). Mirrors the rules in
   * summarizeBookingAttendance(): only verified MENTOR / STUDENT intervals
   * count, and "meeting ended" requires a verified meeting.ended webhook not
   * older than the latest join.
   */
  private buildAttendanceFilter(filter: MentorSessionAttendanceFilter): SQL {
    const intervals = zuvyMentorSessionAttendanceIntervals;
    const booking = zuvyMentorSlotBooking;

    const roleIntervals = (role?: 'STUDENT' | 'MENTOR') =>
      db
        .select({ one: sql`1` })
        .from(intervals)
        .where(
          and(
            eq(intervals.bookingId, booking.id),
            role ? eq(intervals.participantRole, role) : undefined,
          ),
        );

    const studentJoined = exists(roleIntervals('STUDENT'));
    const mentorJoined = exists(roleIntervals('MENTOR'));
    const anyoneJoined = exists(roleIntervals());

    const meetingEnded = exists(
      db
        .select({ one: sql`1` })
        .from(zuvyZoomWebhookEvents)
        .where(
          and(
            eq(zuvyZoomWebhookEvents.eventType, 'meeting.ended'),
            eq(zuvyZoomWebhookEvents.processingStatus, 'PROCESSED'),
            eq(zuvyZoomWebhookEvents.meetingId, booking.zoomMeetingId),
            sql`COALESCE((${zuvyZoomWebhookEvents.payload}->'payload'->'object'->>'end_time')::timestamptz, ${zuvyZoomWebhookEvents.receivedAt})
              >= COALESCE((SELECT MAX(${intervals.joinedAt}) FROM ${intervals} WHERE ${intervals.bookingId} = ${booking.id}), '-infinity'::timestamptz)`,
          ),
        ),
    );

    const joinedLate = (role: 'STUDENT' | 'MENTOR') =>
      sql`(SELECT MIN(${intervals.joinedAt}) FROM ${intervals}
            WHERE ${intervals.bookingId} = ${booking.id}
              AND ${intervals.participantRole} = ${role})
          >= ${zuvyMentorSlotAvailability.slotStartDateTime}
             + (${`${LATE_JOIN_THRESHOLD_MINUTES} minutes`})::interval`;

    switch (filter) {
      case 'BOTH_JOINED':
        return and(studentJoined, mentorJoined);
      case 'STUDENT_NO_SHOW':
        return and(meetingEnded, mentorJoined, not(studentJoined));
      case 'MENTOR_NO_SHOW':
        return and(meetingEnded, studentJoined, not(mentorJoined));
      case 'SCHEDULED':
        return and(
          gte(zuvyMentorSlotAvailability.slotStartDateTime, sql`NOW()`),
          sql`COALESCE(${booking.status}, '') <> 'cancelled'`,
          sql`COALESCE(${booking.sessionLifecycleState}, '') <> 'CANCELLED'`,
          not(anyoneJoined),
          not(meetingEnded),
        );
      case 'JOINED_LATE':
        return or(joinedLate('STUDENT'), joinedLate('MENTOR'));
    }
  }

  /**
   * One recording row per booking: a finished upload (COMPLETED + drive_link)
   * if any exists, otherwise the most recent row so in-progress/failed states
   * are still visible. Only queried for the current page's bookings.
   */
  private async getRecordingsForBookings(bookingIds: number[]) {
    const result = new Map<number, { url: string | null; status: string }>();
    if (!bookingIds.length) return result;

    const isFinal = sql`(${zuvyMentorSessionRecordings.status} = ${RECORDING_FINAL_STATUS} AND ${zuvyMentorSessionRecordings.driveLink} IS NOT NULL)`;

    const recordings = await db
      .selectDistinctOn([zuvyMentorSessionRecordings.mentorBookingId], {
        mentorBookingId: zuvyMentorSessionRecordings.mentorBookingId,
        status: zuvyMentorSessionRecordings.status,
        driveLink: zuvyMentorSessionRecordings.driveLink,
      })
      .from(zuvyMentorSessionRecordings)
      .where(inArray(zuvyMentorSessionRecordings.mentorBookingId, bookingIds))
      .orderBy(
        zuvyMentorSessionRecordings.mentorBookingId,
        desc(isFinal),
        desc(zuvyMentorSessionRecordings.id),
      );

    for (const rec of recordings) {
      const final = rec.status === RECORDING_FINAL_STATUS && !!rec.driveLink;
      result.set(rec.mentorBookingId, {
        url: final ? rec.driveLink : null,
        status: rec.status,
      });
    }

    return result;
  }

  /**
   * Participant-wise attendance for the current page's bookings, from
   * zuvy_mentor_session_attendance_intervals (written by the Zoom
   * participant webhooks). "Meeting ended" comes only from verified
   * (PROCESSED) meeting.ended webhooks already stored in
   * zuvy_zoom_webhook_events — never from completedAt, recordings or time.
   * Two page-scoped queries; no joins added to the list query.
   */
  private async getParticipantAttendanceForBookings(
    rows: {
      bookingId: number;
      status: string | null;
      lifecycleState: string | null;
      isZoomMeet: boolean | null;
      zoomMeetingId: string | null;
      slotStart: Date | null;
      slotEnd?: Date | null;
    }[],
    now: Date,
  ) {
    const result = new Map<
      number,
      ReturnType<typeof summarizeBookingAttendance>
    >();
    if (!rows.length) return result;

    const bookingIds = rows.map((row) => row.bookingId);
    const meetingIds = [
      ...new Set(rows.map((row) => row.zoomMeetingId).filter(Boolean)),
    ] as string[];

    const [intervals, endedEvents] = await Promise.all([
      db
        .select({
          bookingId: zuvyMentorSessionAttendanceIntervals.bookingId,
          participantRole: zuvyMentorSessionAttendanceIntervals.participantRole,
          joinedAt: zuvyMentorSessionAttendanceIntervals.joinedAt,
          leftAt: zuvyMentorSessionAttendanceIntervals.leftAt,
        })
        .from(zuvyMentorSessionAttendanceIntervals)
        .where(
          inArray(zuvyMentorSessionAttendanceIntervals.bookingId, bookingIds),
        ),
      meetingIds.length
        ? db
            .select({
              meetingId: zuvyZoomWebhookEvents.meetingId,
              endedAt: sql<string>`MAX(COALESCE((${zuvyZoomWebhookEvents.payload}->'payload'->'object'->>'end_time')::timestamptz, ${zuvyZoomWebhookEvents.receivedAt}))`,
            })
            .from(zuvyZoomWebhookEvents)
            .where(
              and(
                eq(zuvyZoomWebhookEvents.eventType, 'meeting.ended'),
                eq(zuvyZoomWebhookEvents.processingStatus, 'PROCESSED'),
                inArray(zuvyZoomWebhookEvents.meetingId, meetingIds),
              ),
            )
            .groupBy(zuvyZoomWebhookEvents.meetingId)
        : Promise.resolve(
            [] as { meetingId: string | null; endedAt: string }[],
          ),
    ]);

    const endedByMeeting = new Map(
      endedEvents.map((e) => [e.meetingId, new Date(e.endedAt)]),
    );
    const intervalsByBooking = new Map<number, typeof intervals>();
    for (const interval of intervals) {
      const list = intervalsByBooking.get(interval.bookingId) ?? [];
      list.push(interval);
      intervalsByBooking.set(interval.bookingId, list);
    }

    for (const row of rows) {
      result.set(
        row.bookingId,
        summarizeBookingAttendance(
          intervalsByBooking.get(row.bookingId) ?? [],
          {
            hasZoomMeeting: row.isZoomMeet !== false && !!row.zoomMeetingId,
            isCancelled:
              row.status === 'cancelled' || row.lifecycleState === 'CANCELLED',
            meetingEndedAt: endedByMeeting.get(row.zoomMeetingId) ?? null,
            now,
            scheduledStart: row.slotStart ? new Date(row.slotStart) : null,
            scheduledEnd: row.slotEnd ? new Date(row.slotEnd) : null,
          },
        ),
      );
    }

    return result;
  }

  /**
   * Each student's credits now, worked out from their bookings with the
   * current rules (CreditService — the same numbers the student sees). One
   * query for all students on the page. These are the learner's CURRENT
   * credits, not a per-booking historical value.
   */
  private async getCreditsForStudents(
    studentIds: Array<bigint | number | string | null>,
    now: Date,
  ): Promise<Map<string, CreditState>> {
    const ids = studentIds.filter((id) => id !== null && id !== undefined);
    if (!ids.length) return new Map();
    const config = await this.mentorshipConfig.get();
    return this.creditService.getStates(ids, config, db, now);
  }

  private toCreditFields(credit: CreditState | undefined) {
    return {
      creditsAssigned: credit?.creditsAssigned ?? null,
      creditsUsed: credit?.creditsUsed ?? null,
      creditsLeft: credit?.creditsLeft ?? null,
      nextEligibleDate: credit?.nextEligibleDate ?? null,
    };
  }

  /**
   * One session as the list, export and detail return it. `row` has the
   * sessionColumns plus ids, names, course, batch and slot times.
   */
  private presentSession(
    row: any,
    extra: {
      recording: { status: string | null; url: string | null } | null;
      attendance: ReturnType<typeof summarizeBookingAttendance> | undefined;
      credit: CreditState | undefined;
    },
    now: Date,
  ) {
    const sessionStatus = sessionStatusOf(row);
    const slotEnd = toDate(row.slotEnd);
    const mentorAtt = extra.attendance?.mentorAttendance;
    const studentAtt = extra.attendance?.studentAttendance;
    const feedback = mentorFeedbackParts(row.mentorFeedback);
    const recordingStatus = adminRecordingStatus(
      {
        sessionStatus,
        slotEnd,
        hasZoomMeeting: row.isZoomMeet !== false && !!row.zoomMeetingId,
        recording: extra.recording,
      },
      now,
    );

    return {
      bookingId: row.bookingId,
      courseName: row.courseName ?? null,
      batchName: row.batchName ?? null,
      mentor: {
        id: Number(row.mentorId),
        name: row.mentorName ?? null,
        email: row.mentorEmail ?? null,
        removed: row.mentorRemoved === true,
      },
      student: {
        id: Number(row.studentId),
        name: row.studentName ?? null,
        email: row.studentEmail ?? null,
        removed: row.studentRemoved === true,
      },
      slotStart: row.slotStart ?? null,
      slotEnd: row.slotEnd ?? null,
      // upcoming | action_needed | completed | missed | cancelled
      sessionStatus,
      status: row.status,
      lifecycleState: row.lifecycleState,
      rescheduleStatus: row.rescheduleStatus,
      // Only while the request waits for an answer (Action needed).
      reschedule:
        row.rescheduleStatus === 'pending'
          ? {
              requestedAt: row.rescheduleRequestedAt ?? null,
              reason: row.rescheduleReason ?? null,
              proposedStart: toDate(row.rescheduleProposedStart),
              proposedEnd: toDate(row.rescheduleProposedEnd),
            }
          : null,
      meetingLink: joinLink(row.meetingLink),
      // First join and last leave from the Zoom events; leave is null while
      // the person is still in the call.
      mentorJoinedAt:
        mentorAtt?.joinedAt ?? toDate(row.bookingMentorJoinedAt) ?? null,
      mentorLeftAt: mentorAtt?.leftAt ?? null,
      studentJoinedAt:
        studentAtt?.joinedAt ?? toDate(row.bookingStudentJoinedAt) ?? null,
      studentLeftAt: studentAtt?.leftAt ?? null,
      joinedAt: row.joinedAt,
      leftAt: row.leftAt,
      bookedAt: row.bookedAt,
      cancelledAt: row.cancelledAt,
      completedAt: row.completedAt,
      cancelledBy: row.cancelledBy,
      cancellationAskedBy: row.cancellationAskedBy ?? null,
      cancellationCategory: row.cancellationCategory ?? null,
      cancellationReason: row.cancellationReason,
      mentorRating: row.mentorRating,
      studentRating: row.studentRating,
      mentorFeedback: row.mentorFeedback,
      studentFeedback: row.studentFeedback,
      mentorNotes: feedback.notes,
      areasToImprove: feedback.areasToImprove,
      recordingUrl:
        recordingStatus === 'ready' ? (extra.recording?.url ?? null) : null,
      // ready | processing | unavailable | not_applicable
      recordingStatus,
      ...this.toCreditFields(extra.credit),
      ...extra.attendance,
    };
  }

  /**
   * Reschedule steps of one booking, from its notifications (each step
   * notifies one or both people; the same step is listed once).
   */
  private async getRescheduleEvents(
    bookingId: number,
  ): Promise<Array<{ event: string; timestamp: Date }>> {
    const rows = await db
      .select({
        type: zuvyNotifications.type,
        createdAt: zuvyNotifications.createdAt,
      })
      .from(zuvyNotifications)
      .where(
        and(
          eq(zuvyNotifications.referenceType, 'booking'),
          eq(zuvyNotifications.referenceId, bookingId),
          inArray(zuvyNotifications.type, Object.keys(RESCHEDULE_EVENTS)),
        ),
      )
      .orderBy(asc(zuvyNotifications.createdAt), asc(zuvyNotifications.id));

    const seen = new Set<string>();
    const events: Array<{ event: string; timestamp: Date }> = [];
    for (const r of rows) {
      if (!r.createdAt) continue;
      const at = new Date(r.createdAt);
      // Both people's copies of one step are written in the same moment.
      const key = `${r.type}@${Math.floor(at.getTime() / 1000)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      events.push({ event: RESCHEDULE_EVENTS[r.type], timestamp: at });
    }
    return events;
  }
}
