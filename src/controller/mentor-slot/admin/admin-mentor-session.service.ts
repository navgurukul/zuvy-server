import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { SQL, and, asc, eq, gte, inArray, lte, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import { db } from '../../../db';
import {
  users,
  zuvyBatchEnrollments,
  zuvyBatches,
  zuvyBootcamps,
  zuvyBootcampType,
  zuvyMentorSlotAvailability,
  zuvyMentorSlotBooking,
  zuvyMentorSessionAttendance,
  zuvyMentorSessionAttendanceIntervals,
  zuvyMentorSlotManagement,
} from '../../../../drizzle/schema';
import { NotificationEmailService } from 'src/notification/email/email.service';
import { MentorSlotService } from '../mentor-slot.service';
import { ZoomService } from 'src/services/zoom/zoom.service';
import { ADMIN_ZOOM_NAME_SUFFIX } from '../attendance/mentor-attendance.util';
import {
  clipToSessionWindow,
  sessionPresenceWindow,
} from '../attendance/mentor-session-attendance';
import { MentorDashboardRange } from './dto/overview.dto';

/** A session shows from this many minutes before it starts... */
export const LIVE_WINDOW_BEFORE_START_MIN = 10;
/** ...until this many minutes after it ends. */
export const LIVE_WINDOW_AFTER_END_MIN = 15;
/** A missing mentor or student counts as "needs attention" this many minutes after start. */
export const ATTENTION_AFTER_START_MIN = 5;

/** An admin cancel needs a reason at least this long (after trimming). */
export const ADMIN_CANCEL_REASON_MIN_LENGTH = 10;
const ADMIN_CANCEL_SHORT_NOTICE_MS = 24 * 60 * 60 * 1000;

const MINUTE = 60 * 1000;
const IST = 'Asia/Kolkata';

const istDay = (date: Date) =>
  date.toLocaleDateString('en-CA', { timeZone: IST });

const shiftDay = (day: string, amount: number) => {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + amount);
  return date.toISOString().slice(0, 10);
};

export const getMentorDashboardRangeDates = (
  range: MentorDashboardRange = 'today',
  now = new Date(),
) => {
  const today = istDay(now);
  if (range === 'month') return { from: `${today.slice(0, 7)}-01`, to: today };
  if (range === 'week') {
    const weekday = new Date(`${today}T00:00:00.000Z`).getUTCDay();
    const monday = shiftDay(today, -((weekday + 6) % 7));
    return { from: monday, to: shiftDay(monday, 6) };
  }
  return { from: today, to: today };
};

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const formatSessionTime = (start: Date, end: Date) => {
  const tz = 'Asia/Kolkata';
  const date = start.toLocaleDateString('en-IN', {
    timeZone: tz,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });
  const time = (d: Date) =>
    d.toLocaleTimeString('en-IN', {
      timeZone: tz,
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  return `${date}, ${time(start)} - ${time(end)} IST`;
};

export type LivePhase = 'starting_soon' | 'in_progress' | 'ended';

/**
 * Join status of a live session, worked out from the server clock and Zoom's
 * join/leave events.
 * - `in_progress`: mentor and student are both in the meeting now.
 * - `waiting`: the first 5 minutes after start with someone not joined yet
 *   (shown, but not counted as needing attention).
 * - `*_not_joined` / `no_one_joined`: 5+ minutes in and someone never joined.
 * - `*_left` / `both_left`: they joined earlier but aren't in the meeting now.
 */
export type LiveJoinStatus =
  | 'mentor_not_joined'
  | 'student_not_joined'
  | 'no_one_joined'
  | 'mentor_left'
  | 'student_left'
  | 'both_left'
  | 'waiting'
  | 'in_progress'
  | 'starting_soon'
  | 'ended';

/** Live panel order (design): problems first, ended last. */
export const LIVE_JOIN_STATUS_ORDER: LiveJoinStatus[] = [
  'mentor_not_joined',
  'student_not_joined',
  'no_one_joined',
  'mentor_left',
  'student_left',
  'both_left',
  'waiting',
  'in_progress',
  'starting_soon',
  'ended',
];

/** One Zoom join/leave interval of a live session (mentor or student). */
export interface LiveInterval {
  participantRole: string;
  joinedAt: Date | string | null;
  leftAt: Date | string | null;
}

const toTime = (value: Date | string | null | undefined) => {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
};

/**
 * Whether one person is in the meeting now, from the booking's first-join
 * time and Zoom's join/leave intervals for their role.
 * - No join recorded anywhere: not joined, not in the meeting.
 * - Intervals recorded: in the meeting while an interval is open (joined,
 *   not left yet); joinedAt is the first join, leftAt the last leave.
 * - Joined but no intervals (only the first-join webhook arrived): treated
 *   as in the meeting, since no leave was ever seen.
 */
export function livePresence(
  firstJoinedAt: Date | string | null | undefined,
  intervals: LiveInterval[],
) {
  const joins = intervals
    .map((i) => toTime(i.joinedAt))
    .filter((t): t is number => t !== null);
  const first = [toTime(firstJoinedAt), ...joins].filter(
    (t): t is number => t !== null,
  );
  const joinedAt = first.length ? Math.min(...first) : null;
  if (joinedAt === null) {
    return { joined: false, inMeeting: false, joinedAt: null, leftAt: null };
  }
  if (!joins.length) {
    return { joined: true, inMeeting: true, joinedAt, leftAt: null };
  }
  const inMeeting = intervals.some(
    (i) => toTime(i.joinedAt) !== null && toTime(i.leftAt) === null,
  );
  const leaves = intervals
    .map((i) => toTime(i.leftAt))
    .filter((t): t is number => t !== null);
  return {
    joined: true,
    inMeeting,
    joinedAt,
    leftAt: !inMeeting && leaves.length ? Math.max(...leaves) : null,
  };
}

const iso = (t: number | null) =>
  t === null ? null : new Date(t).toISOString();

/**
 * True when the session's course (booking course, or the mentor profile's for
 * older bookings) has mentorship turned on. Bookings of courses where it was
 * turned off later are left out of the admin Mentorship pages.
 */
const mentorshipCourse = (courseId: SQL) =>
  sql`${courseId} IN (SELECT ${zuvyBootcampType.bootcampId} FROM ${zuvyBootcampType} WHERE ${zuvyBootcampType.mentorshipEnabled} = true)`;

export interface RequestUser {
  id: number | string;
  roles?: string[];
  orgId?: number | string | null;
}

@Injectable()
export class AdminMentorSessionService {
  private readonly logger = new Logger(AdminMentorSessionService.name);

  constructor(
    private readonly mentorSlotService: MentorSlotService,
    private readonly emailService: NotificationEmailService,
    private readonly zoomService: ZoomService,
  ) {}

  /**
   * Live mentor sessions for an organisation (optionally one course), plus how
   * many of them need attention because the mentor or student hasn't joined
   * 5+ minutes after start. A session counts once even if both are missing.
   */
  async getLiveSessions(
    user: RequestUser,
    orgId: number,
    bootcampId?: number,
    summaryOnly = false,
    // Only the sessions that need attention (the count stays the full count).
    needsAttentionOnly = false,
  ) {
    if (bootcampId) {
      // One course (the course Mentorship tab): admins, or Ops when the
      // course's "View Mentorship" setting is on.
      await this.assertCanViewCourse(user, orgId, bootcampId);
    } else {
      this.assertCanViewOrg(user, orgId);
    }

    const now = new Date();
    const windowStartsBy = new Date(
      now.getTime() + LIVE_WINDOW_BEFORE_START_MIN * MINUTE,
    );
    const windowEndsAfter = new Date(
      now.getTime() - LIVE_WINDOW_AFTER_END_MIN * MINUTE,
    );

    const mentorUser = alias(users, 'mentor_user');
    const studentUser = alias(users, 'student_user');

    // Older bookings have no bootcamp_id; use the mentor profile's course.
    const courseId = sql<
      number | null
    >`COALESCE(${zuvyMentorSlotBooking.bootcampId}, ${zuvyMentorSlotManagement.bootcampId})`;

    // The student's batch in this course (latest enrollment if several),
    // for the O2 card's "Course · Batch · Time" line.
    const batchName = sql<string | null>`(
      SELECT ${zuvyBatches.name}
      FROM ${zuvyBatchEnrollments}
      JOIN ${zuvyBatches} ON ${zuvyBatches.id} = ${zuvyBatchEnrollments.batchId}
      WHERE ${zuvyBatchEnrollments.userId} = ${zuvyMentorSlotBooking.studentUserId}
        AND ${zuvyBatchEnrollments.bootcampId} = ${courseId}
      ORDER BY ${zuvyBatchEnrollments.id} DESC
      LIMIT 1
    )`;

    const conditions = [
      eq(zuvyMentorSlotBooking.organizationId, orgId),
      ne(zuvyMentorSlotBooking.status, 'cancelled'),
      ne(zuvyMentorSlotBooking.sessionLifecycleState, 'CANCELLED'),
      // start - 10 min <= now  <=>  start <= now + 10 min
      lte(zuvyMentorSlotAvailability.slotStartDateTime, windowStartsBy),
      // now <= end + 15 min  <=>  end >= now - 15 min
      gte(zuvyMentorSlotAvailability.slotEndDateTime, windowEndsAfter),
      mentorshipCourse(courseId),
    ];
    if (bootcampId) {
      conditions.push(sql`${courseId} = ${bootcampId}`);
    }

    const rows = await db
      .select({
        bookingId: zuvyMentorSlotBooking.id,
        bootcampId: courseId,
        bootcampName: zuvyBootcamps.name,
        batchName,
        slotStart: zuvyMentorSlotAvailability.slotStartDateTime,
        slotEnd: zuvyMentorSlotAvailability.slotEndDateTime,
        topic: zuvyMentorSlotAvailability.topic,
        lifecycleState: zuvyMentorSlotBooking.sessionLifecycleState,
        meetingLink: zuvyMentorSlotBooking.meetingLink,
        mentorJoinedAt: zuvyMentorSlotBooking.mentorJoinedAt,
        studentJoinedAt: zuvyMentorSlotBooking.studentJoinedAt,
        mentorId: zuvyMentorSlotBooking.mentorUserId,
        mentorName: mentorUser.name,
        mentorEmail: mentorUser.email,
        studentId: zuvyMentorSlotBooking.studentUserId,
        studentName: studentUser.name,
        studentEmail: studentUser.email,
      })
      .from(zuvyMentorSlotBooking)
      .innerJoin(
        zuvyMentorSlotAvailability,
        eq(
          zuvyMentorSlotBooking.slotAvailabilityId,
          zuvyMentorSlotAvailability.id,
        ),
      )
      .innerJoin(
        zuvyMentorSlotManagement,
        eq(
          zuvyMentorSlotAvailability.mentorSlotManagementId,
          zuvyMentorSlotManagement.id,
        ),
      )
      .leftJoin(zuvyBootcamps, sql`${zuvyBootcamps.id} = ${courseId}`)
      .leftJoin(
        mentorUser,
        eq(zuvyMentorSlotBooking.mentorUserId, mentorUser.id),
      )
      .leftJoin(
        studentUser,
        eq(zuvyMentorSlotBooking.studentUserId, studentUser.id),
      )
      .where(and(...conditions));

    // Zoom join/leave intervals, so Live now shows who is in the meeting now
    // (not just who joined at some point).
    const intervalsByBooking = new Map<number, LiveInterval[]>();
    if (rows.length) {
      const intervals = await db
        .select({
          bookingId: zuvyMentorSessionAttendanceIntervals.bookingId,
          participantRole: zuvyMentorSessionAttendanceIntervals.participantRole,
          joinedAt: zuvyMentorSessionAttendanceIntervals.joinedAt,
          leftAt: zuvyMentorSessionAttendanceIntervals.leftAt,
        } as any)
        .from(zuvyMentorSessionAttendanceIntervals)
        .where(
          inArray(
            zuvyMentorSessionAttendanceIntervals.bookingId,
            rows.map((r) => r.bookingId),
          ),
        );
      for (const i of intervals as any[]) {
        const list = intervalsByBooking.get(Number(i.bookingId)) ?? [];
        list.push(i);
        intervalsByBooking.set(Number(i.bookingId), list);
      }
    }

    const sessions = rows
      .map((r) =>
        this.toLiveSession(
          {
            ...r,
            intervals: intervalsByBooking.get(Number(r.bookingId)) ?? [],
          },
          now,
        ),
      )
      .sort(
        (a, b) =>
          LIVE_JOIN_STATUS_ORDER.indexOf(a.joinStatus) -
            LIVE_JOIN_STATUS_ORDER.indexOf(b.joinStatus) ||
          new Date(a.slotStart).getTime() - new Date(b.slotStart).getTime() ||
          a.bookingId - b.bookingId,
      );

    const needsAttentionCount = sessions.filter((s) => s.needsAttention).length;

    if (summaryOnly) {
      return {
        serverTime: now.toISOString(),
        needsAttentionCount,
        hasMentorshipCourses: await this.orgHasMentorshipCourses(orgId),
      };
    }

    const listed = needsAttentionOnly
      ? sessions.filter((s) => s.needsAttention)
      : sessions;
    return {
      serverTime: now.toISOString(),
      total: listed.length,
      needsAttentionCount,
      sessions: listed,
    };
  }

  /**
   * Top of the admin Mentorship page: the org's mentorship courses (for the
   * course filter) and the day's numbers. Live now / need attention use the
   * same rules as getLiveSessions, so they always match the live cards.
   */
  async getOverview(
    user: RequestUser,
    orgId: number,
    bootcampId?: number,
    bootcampName?: string,
    date?: string,
    range: MentorDashboardRange = 'today',
  ) {
    this.assertCanViewOrg(user, orgId);
    const selectedRange = date
      ? { from: date, to: date }
      : getMentorDashboardRangeDates(range);
    const rangeStart = new Date(`${selectedRange.from}T00:00:00.000+05:30`);
    const rangeEnd = new Date(`${selectedRange.to}T23:59:59.999+05:30`);
    if (isNaN(rangeStart.getTime()) || isNaN(rangeEnd.getTime())) {
      throw new BadRequestException('date range must contain valid dates.');
    }

    const courses = await db
      .select({ id: zuvyBootcamps.id, name: zuvyBootcamps.name })
      .from(zuvyBootcamps)
      .innerJoin(
        zuvyBootcampType,
        eq(zuvyBootcampType.bootcampId, zuvyBootcamps.id),
      )
      .where(
        and(
          eq(zuvyBootcamps.organizationId, orgId),
          eq(zuvyBootcampType.mentorshipEnabled, true),
        ),
      )
      .groupBy(zuvyBootcamps.id, zuvyBootcamps.name)
      .orderBy(asc(zuvyBootcamps.name));

    let selectedBootcampId = bootcampId;
    if (!selectedBootcampId && bootcampName?.trim()) {
      const matchingCourse = courses.find(
        (course) =>
          course.name.trim().toLocaleLowerCase() ===
          bootcampName.trim().toLocaleLowerCase(),
      );
      if (!matchingCourse) {
        throw new NotFoundException(
          'Course not found in this organisation or mentorship is disabled.',
        );
      }
      selectedBootcampId = matchingCourse.id;
    }
    if (selectedBootcampId) {
      await this.assertCourseHasMentorship(orgId, selectedBootcampId);
    }
    const responseCourses = selectedBootcampId
      ? courses.filter((course) => course.id === selectedBootcampId)
      : courses;

    // Older bookings have no bootcamp_id; use the mentor profile's course.
    const courseId = sql<
      number | null
    >`COALESCE(${zuvyMentorSlotBooking.bootcampId}, ${zuvyMentorSlotManagement.bootcampId})`;
    const conditions = [
      eq(zuvyMentorSlotBooking.organizationId, orgId),
      ne(zuvyMentorSlotBooking.status, 'cancelled'),
      ne(zuvyMentorSlotBooking.sessionLifecycleState, 'CANCELLED'),
      gte(zuvyMentorSlotAvailability.slotStartDateTime, rangeStart),
      lte(zuvyMentorSlotAvailability.slotStartDateTime, rangeEnd),
      mentorshipCourse(courseId),
    ];
    if (selectedBootcampId) {
      conditions.push(sql`${courseId} = ${selectedBootcampId}`);
    }

    const [counts] = await db
      .select({
        sessions: sql<number>`COUNT(*)`,
        completed: sql<number>`COUNT(*) FILTER (WHERE ${zuvyMentorSlotBooking.sessionLifecycleState} = 'COMPLETED')`,
        noShows: sql<number>`COUNT(*) FILTER (WHERE ${zuvyMentorSessionAttendance.outcome} IN ('STUDENT_NO_SHOW', 'MENTOR_NO_SHOW', 'NOBODY_JOINED'))`,
      })
      .from(zuvyMentorSlotBooking)
      .innerJoin(
        zuvyMentorSlotAvailability,
        eq(
          zuvyMentorSlotBooking.slotAvailabilityId,
          zuvyMentorSlotAvailability.id,
        ),
      )
      .innerJoin(
        zuvyMentorSlotManagement,
        eq(
          zuvyMentorSlotAvailability.mentorSlotManagementId,
          zuvyMentorSlotManagement.id,
        ),
      )
      .leftJoin(
        zuvyMentorSessionAttendance,
        and(
          eq(
            zuvyMentorSessionAttendance.mentorBookingId,
            zuvyMentorSlotBooking.id,
          ),
          eq(zuvyMentorSessionAttendance.status, 'RECORDED'),
        ),
      )
      .where(and(...conditions));

    const live = await this.getLiveSessions(
      user,
      orgId,
      selectedBootcampId,
      false,
    );

    return {
      range: date ? 'custom' : range,
      date:
        selectedRange.from === selectedRange.to
          ? selectedRange.from
          : undefined,
      from: selectedRange.from,
      to: selectedRange.to,
      courses: responseCourses,
      stats: {
        sessions: Number(counts?.sessions ?? 0),
        completed: Number(counts?.completed ?? 0),
        noShows: Number(counts?.noShows ?? 0),
        sessionsToday: Number(counts?.sessions ?? 0),
        liveNow: 'total' in live ? live.total : 0,
        needAttentionNow: live.needsAttentionCount,
        completedToday: Number(counts?.completed ?? 0),
        noShowsToday: Number(counts?.noShows ?? 0),
      },
    };
  }

  /**
   * Ops cancels a session for the student and mentor. Allowed any time before
   * the session ends (upcoming, under 24 hours, or live). The student gets the
   * credit back, the booking gap is recalculated, and both people are told
   * with the reason.
   */
  async cancelSession(
    user: RequestUser,
    bookingId: number,
    input:
      | string
      | {
          reason: string;
          cancellationCategory?: string;
          askedBy?: 'mentor' | 'student' | 'ops';
        },
    bootcampId?: number,
  ) {
    this.assertIsAdmin(user, 'cancel mentor sessions');

    const rawReason = typeof input === 'string' ? input : input?.reason;
    const cancellationCategory =
      typeof input === 'string' ? 'Other' : input?.cancellationCategory;
    const askedBy = typeof input === 'string' ? 'ops' : input?.askedBy;
    const reason = (rawReason ?? '').trim();
    if (reason.length < ADMIN_CANCEL_REASON_MIN_LENGTH) {
      throw new BadRequestException(
        `Cancellation reason must be at least ${ADMIN_CANCEL_REASON_MIN_LENGTH} characters.`,
      );
    }

    const mentorUser = alias(users, 'mentor_user');
    const studentUser = alias(users, 'student_user');
    const courseId = sql<
      number | null
    >`COALESCE(${zuvyMentorSlotBooking.bootcampId}, ${zuvyMentorSlotManagement.bootcampId})`;

    const [session] = await db
      .select({
        organizationId: zuvyMentorSlotBooking.organizationId,
        bootcampId: courseId,
        slotId: zuvyMentorSlotAvailability.id,
        slotStart: zuvyMentorSlotAvailability.slotStartDateTime,
        slotEnd: zuvyMentorSlotAvailability.slotEndDateTime,
        mentorName: mentorUser.name,
        mentorEmail: mentorUser.email,
        studentName: studentUser.name,
        studentEmail: studentUser.email,
      })
      .from(zuvyMentorSlotBooking)
      .innerJoin(
        zuvyMentorSlotAvailability,
        eq(
          zuvyMentorSlotBooking.slotAvailabilityId,
          zuvyMentorSlotAvailability.id,
        ),
      )
      .innerJoin(
        zuvyMentorSlotManagement,
        eq(
          zuvyMentorSlotAvailability.mentorSlotManagementId,
          zuvyMentorSlotManagement.id,
        ),
      )
      .leftJoin(
        mentorUser,
        eq(zuvyMentorSlotBooking.mentorUserId, mentorUser.id),
      )
      .leftJoin(
        studentUser,
        eq(zuvyMentorSlotBooking.studentUserId, studentUser.id),
      )
      .where(eq(zuvyMentorSlotBooking.id, bookingId))
      .limit(1);

    if (!session) {
      throw new NotFoundException('Booking not found.');
    }

    this.assertCanActOnOrg(
      user,
      session.organizationId,
      'You can only cancel mentor sessions of your own organisation.',
    );

    if (bootcampId) {
      await this.assertCourseHasMentorship(session.organizationId, bootcampId);
      if (!session.bootcampId || Number(session.bootcampId) !== bootcampId) {
        throw new NotFoundException(
          'Booking does not belong to the selected course.',
        );
      }
    } else if (session.bootcampId) {
      await this.assertCourseHasMentorship(
        session.organizationId,
        Number(session.bootcampId),
      );
    }

    const slotStart = new Date(session.slotStart);
    const slotEnd = new Date(session.slotEnd);
    const sessionTime = formatSessionTime(slotStart, slotEnd);
    // Under 24h (or live) nobody else could realistically book it: close it.
    const closeSlot =
      slotStart.getTime() - Date.now() < ADMIN_CANCEL_SHORT_NOTICE_MS;

    await this.mentorSlotService.applyCancellation(bookingId, reason, 'admin', {
      cancellationCategory,
      cancellationAskedBy: askedBy,
      closeSlot,
      // Admins may cancel a live session; assertCancellableAt below still
      // rejects one that has ended or been completed.
      allowStarted: true,
      // Re-checked on the locked row so a reschedule or completion that lands
      // between the lookup above and this cancel cannot slip through.
      beforeCancel: (booking) => {
        if (booking.slotAvailabilityId !== session.slotId) {
          throw new ConflictException(
            'This session was rescheduled just now. Reload and try again.',
          );
        }
        this.assertCancellableAt(
          { slotEnd, completedAt: booking.completedAt },
          new Date(),
        );
      },
      studentMessage: `The Zuvy team cancelled your mentorship session on ${sessionTime}. Reason: ${reason}. Your session credit has been returned, so you can book again.`,
      mentorMessage: `The Zuvy team cancelled your mentorship session on ${sessionTime}. Reason: ${reason}.`,
    });

    this.logger.log(
      `Admin ${user.id} cancelled mentor booking ${bookingId} (org ${session.organizationId})`,
    );

    this.emailCancellation(
      session.studentEmail,
      session.studentName,
      sessionTime,
      reason,
      'Your session credit has been returned, so you can book another session.',
    );
    this.emailCancellation(
      session.mentorEmail,
      session.mentorName,
      sessionTime,
      reason,
      closeSlot
        ? 'The slot has been closed, so no one else can book it.'
        : 'The slot is open again for other students to book.',
    );

    return {
      message: 'Session cancelled. The student and mentor have been told.',
      bookingId,
      cancelledBy: 'admin',
      cancellationCategory,
      askedBy,
      reason,
      creditReturned: true,
    };
  }

  /**
   * An admin or super admin accepts or declines a student's pending
   * reschedule request in place of the mentor (decision, 17 Dec 2026). The
   * same rules as the mentor's answer apply; the student and the mentor are
   * both told it was the Zuvy team. Who did it is in the audit log
   * (TrackAction on the controller).
   */
  async answerReschedule(
    user: RequestUser,
    bootcampId: number,
    bookingId: number,
    decision: 'accept' | 'decline',
  ) {
    this.assertIsAdmin(user, 'answer reschedule requests');

    const studentUser = alias(users, 'student_user');
    const proposedSlot = alias(zuvyMentorSlotAvailability, 'proposed_slot');
    const [session] = await db
      .select({
        organizationId: zuvyMentorSlotBooking.organizationId,
        bootcampId: sql<
          number | null
        >`COALESCE(${zuvyMentorSlotBooking.bootcampId}, ${zuvyMentorSlotManagement.bootcampId})`,
        studentName: studentUser.name,
        slotStart: zuvyMentorSlotAvailability.slotStartDateTime,
        slotEnd: zuvyMentorSlotAvailability.slotEndDateTime,
        proposedStart: proposedSlot.slotStartDateTime,
        proposedEnd: proposedSlot.slotEndDateTime,
      })
      .from(zuvyMentorSlotBooking)
      .innerJoin(
        zuvyMentorSlotAvailability,
        eq(
          zuvyMentorSlotBooking.slotAvailabilityId,
          zuvyMentorSlotAvailability.id,
        ),
      )
      .innerJoin(
        zuvyMentorSlotManagement,
        eq(
          zuvyMentorSlotAvailability.mentorSlotManagementId,
          zuvyMentorSlotManagement.id,
        ),
      )
      .leftJoin(
        proposedSlot,
        eq(zuvyMentorSlotBooking.rescheduleProposedSlotId, proposedSlot.id),
      )
      .leftJoin(
        studentUser,
        eq(zuvyMentorSlotBooking.studentUserId, studentUser.id),
      )
      .where(eq(zuvyMentorSlotBooking.id, bookingId))
      .limit(1);

    if (!session) throw new NotFoundException('Booking not found.');
    this.assertCanActOnOrg(
      user,
      session.organizationId,
      'You can only answer reschedule requests of your own organisation.',
    );
    await this.assertCourseHasMentorship(session.organizationId, bootcampId);
    if (!session.bootcampId || Number(session.bootcampId) !== bootcampId) {
      throw new NotFoundException(
        'Booking does not belong to the selected course.',
      );
    }

    // The service re-checks everything on the locked row (still pending, not
    // cancelled, in time); these lines are only used if it succeeds.
    const student = session.studentName || 'the student';
    const oldTime = formatSessionTime(
      new Date(session.slotStart),
      new Date(session.slotEnd),
    );
    const newTime =
      session.proposedStart && session.proposedEnd
        ? formatSessionTime(
            new Date(session.proposedStart),
            new Date(session.proposedEnd),
          )
        : null;

    const result =
      decision === 'accept'
        ? await this.mentorSlotService.acceptReschedule(
            bookingId,
            undefined,
            undefined,
            {
              studentMessage: `The Zuvy team accepted your reschedule request. New session: ${newTime}.`,
              mentorMessage: `The Zuvy team accepted ${student}'s reschedule request. The session moved to ${newTime}.`,
            },
          )
        : await this.mentorSlotService.declineReschedule(
            bookingId,
            undefined,
            undefined,
            {
              studentMessage: `The Zuvy team declined your reschedule request. Your session stays on ${oldTime}.`,
              mentorMessage: `The Zuvy team declined ${student}'s reschedule request. The session stays on ${oldTime}.`,
            },
          );

    this.logger.log(
      `Admin ${user.id} ${decision === 'accept' ? 'accepted' : 'declined'} the reschedule of mentor booking ${bookingId} (org ${session.organizationId})`,
    );

    return {
      ...result,
      bookingId,
      bootcampId,
      organizationId: session.organizationId,
      studentName: session.studentName,
      decision,
      answeredBy: 'admin',
    };
  }

  /**
   * Visible for tests: an admin can cancel any time before the session ends.
   * A session the mentor already marked complete counts as ended.
   */
  assertCancellableAt(
    session: { slotEnd: Date; completedAt?: Date | null },
    now: Date,
  ) {
    if (session.completedAt || now.getTime() >= session.slotEnd.getTime()) {
      throw new BadRequestException(
        'This session has already ended and can no longer be cancelled.',
      );
    }
  }

  private emailCancellation(
    to: string | null | undefined,
    name: string | null | undefined,
    sessionTime: string,
    reason: string,
    footer: string,
  ) {
    if (!to) return;
    this.emailService
      .sendEmail(
        to,
        'Your mentorship session was cancelled',
        `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <p>Hi {{name}},</p>
          <p>The Zuvy team cancelled your mentorship session on <strong>{{sessionTime}}</strong>.</p>
          <p><strong>Reason:</strong> {{reason}}</p>
          <p>{{footer}}</p>
          <p>If you have questions, write to team@zuvy.org.</p>
          <p style="color: #9CA3AF; font-size: 12px;">© Zuvy by NavGurukul</p>
        </div>`,
        {
          name: escapeHtml(name || 'there'),
          sessionTime: escapeHtml(sessionTime),
          reason: escapeHtml(reason),
          footer: escapeHtml(footer),
        },
      )
      .catch((err) =>
        this.logger.error(`Cancellation email failed: ${err.message}`),
      );
  }

  /**
   * The admin's own link into a live mentor session, to watch who joins and
   * when. Mentorship meetings have registration and a waiting room on, so the
   * plain join link asks an admin to register and then wait to be admitted.
   *
   * joinAs:
   *  - 'cohost': the admin has a licensed Zoom seat in our account. They're
   *    added as an alternative host of the meeting, so they join with host
   *    rights at any time (even before the mentor), with no registration
   *    form or waiting room. With the app scope user:read:zak:admin the link
   *    starts the meeting in their own name without signing in; otherwise
   *    it's the join link and they must be signed in to Zoom as themselves
   *    (signInRequired, message).
   *  - 'registrant': no licensed seat. The meeting is set to let people in
   *    any time with no waiting room, and the admin is registered, so their
   *    own link opens it as "<name> (Zuvy admin)" with no registration form,
   *    without host controls.
   *  - 'participant': Zoom wouldn't register them; the meeting's link
   *    (registered false; Zoom asks for their name and email).
   * The mentor's host (start) link is never given out. Admins are never
   * counted as the mentor or the student: live status and the attendance job
   * match the mentor by the meeting host's id/email and leave admins out.
   *
   * Open from 10 min before start until 15 min after the end (the Live now
   * window).
   */
  async getAdminJoinLink(
    user: RequestUser,
    bookingId: number,
    bootcampId?: number,
  ) {
    this.assertIsAdmin(user, 'join mentor sessions');

    const courseId = sql<
      number | null
    >`COALESCE(${zuvyMentorSlotBooking.bootcampId}, ${zuvyMentorSlotManagement.bootcampId})`;
    const [session] = await db
      .select({
        organizationId: zuvyMentorSlotBooking.organizationId,
        bootcampId: courseId,
        status: zuvyMentorSlotBooking.status,
        lifecycleState: zuvyMentorSlotBooking.sessionLifecycleState,
        meetingLink: zuvyMentorSlotBooking.meetingLink,
        zoomMeetingId: zuvyMentorSlotBooking.zoomMeetingId,
        slotStart: zuvyMentorSlotAvailability.slotStartDateTime,
        slotEnd: zuvyMentorSlotAvailability.slotEndDateTime,
      })
      .from(zuvyMentorSlotBooking)
      .innerJoin(
        zuvyMentorSlotAvailability,
        eq(
          zuvyMentorSlotBooking.slotAvailabilityId,
          zuvyMentorSlotAvailability.id,
        ),
      )
      .innerJoin(
        zuvyMentorSlotManagement,
        eq(
          zuvyMentorSlotAvailability.mentorSlotManagementId,
          zuvyMentorSlotManagement.id,
        ),
      )
      .where(eq(zuvyMentorSlotBooking.id, bookingId))
      .limit(1);

    if (!session) throw new NotFoundException('Booking not found.');

    this.assertCanActOnOrg(
      user,
      session.organizationId,
      'You can only join mentor sessions of your own organisation.',
    );
    if (bootcampId) {
      await this.assertCourseHasMentorship(session.organizationId, bootcampId);
      if (!session.bootcampId || Number(session.bootcampId) !== bootcampId) {
        throw new NotFoundException(
          'Booking does not belong to the selected course.',
        );
      }
    } else if (session.bootcampId) {
      await this.assertCourseHasMentorship(
        session.organizationId,
        Number(session.bootcampId),
      );
    }

    if (
      session.status === 'cancelled' ||
      session.lifecycleState === 'CANCELLED'
    ) {
      throw new BadRequestException('This session was cancelled.');
    }
    const now = new Date();
    const opensAt = new Date(
      new Date(session.slotStart).getTime() -
        LIVE_WINDOW_BEFORE_START_MIN * MINUTE,
    );
    const closesAt = new Date(
      new Date(session.slotEnd).getTime() + LIVE_WINDOW_AFTER_END_MIN * MINUTE,
    );
    if (now < opensAt) {
      throw new BadRequestException(
        `You can join from ${LIVE_WINDOW_BEFORE_START_MIN} minutes before the session starts.`,
      );
    }
    if (now > closesAt) {
      throw new BadRequestException('This session has ended.');
    }
    if (!session.meetingLink && !session.zoomMeetingId) {
      throw new BadRequestException("This session's meeting isn't set up.");
    }

    const base = {
      bookingId,
      joinLink: session.meetingLink ?? null,
      joinClosesAt: closesAt.toISOString(),
      serverTime: now.toISOString(),
    };

    const meetingId = session.zoomMeetingId
      ? String(session.zoomMeetingId)
      : null;
    const [admin] = meetingId
      ? await db
          .select({ name: users.name, email: users.email })
          .from(users)
          .where(eq(users.id, BigInt(user.id)))
          .limit(1)
      : [];
    const email = admin?.email?.trim();

    // 1. Licensed Zoom user in our account: co-host (alternative host).
    if (meetingId && email && (await this.zoomService.isLicensedUser(email))) {
      const cohost = await this.zoomService.addAlternativeHost(
        meetingId,
        email,
      );
      if (cohost.success && cohost.data?.joinUrl) {
        // With the app scope user:read:zak:admin, a start link in the admin's
        // own name: opens with host rights, no Zoom sign-in needed.
        const zak = await this.zoomService.getUserZak(email);
        if (zak.success && zak.token) {
          return {
            ...base,
            url: `https://zoom.us/s/${encodeURIComponent(meetingId)}?zak=${encodeURIComponent(zak.token)}`,
            joinAs: 'cohost' as const,
            registered: true,
            signInRequired: false,
            message: null,
          };
        }
        return {
          ...base,
          url: cohost.data.joinUrl,
          joinAs: 'cohost' as const,
          registered: true,
          signInRequired: true,
          message: `You're a co-host of this session. Sign in to Zoom as ${email} to join with host controls (no registration or waiting room).`,
        };
      }
      this.logger.warn(
        `Admin ${user.id} could not be made co-host of booking ${bookingId}'s meeting: ${cohost.error}`,
      );
    }

    // 2. Any other admin: make sure the meeting lets people in any time with
    // no waiting room (older bookings were made with the waiting room on),
    // then register the admin so they join as "<name> (Zuvy admin)" with no
    // registration form. Zoom then reports their email, so they're never
    // taken for the student.
    let openJoinUrl: string | null = null;
    if (meetingId) {
      const open =
        await this.zoomService.reaffirmMentorMeetingAccessSettings(meetingId);
      if (open.success && open.data?.joinUrl) {
        openJoinUrl = open.data.joinUrl;
      } else {
        this.logger.warn(
          `Could not open booking ${bookingId}'s meeting for admin ${user.id}: ${open.error}`,
        );
      }
    }
    if (meetingId && email) {
      const registered = await this.zoomService.addMeetingRegistrant(
        meetingId,
        {
          email,
          firstName: (admin.name || email.split('@')[0]).trim(),
          // Shown after the name in Zoom, so the mentor knows who it is.
          lastName: ADMIN_ZOOM_NAME_SUFFIX,
        },
      );
      if (registered.success && registered.data?.joinUrl) {
        return {
          ...base,
          url: registered.data.joinUrl,
          joinAs: 'registrant' as const,
          registered: true,
          signInRequired: false,
          message: openJoinUrl
            ? `You join as "${(admin.name || email.split('@')[0]).trim()} ${ADMIN_ZOOM_NAME_SUFFIX}", without host controls. You can join even if the mentor hasn't started the meeting.`
            : "You join without host controls. If the mentor hasn't started the meeting yet, you may have to wait.",
        };
      }
      this.logger.warn(
        `Admin ${user.id} could not be registered on booking ${bookingId}'s meeting: ${registered.error}`,
      );
    }

    // 3. Zoom wouldn't register the admin: the meeting's link (Zoom may ask
    // for their name and email).
    const url = openJoinUrl ?? session.meetingLink;
    if (!url) {
      throw new BadRequestException(
        "Couldn't get a join link from Zoom. Try again in a moment.",
      );
    }
    return {
      ...base,
      url,
      joinAs: 'participant' as const,
      registered: false,
      signInRequired: false,
      message: openJoinUrl
        ? "Zoom couldn't register you, so it will ask for your name and email. You can join even if the mentor hasn't started the meeting."
        : "Zoom couldn't register you, so it may ask you to register and the mentor may need to admit you from the waiting room.",
    };
  }

  /** Visible for tests: works out phase and attention for one session at `now`. */
  toLiveSession(r: any, now: Date) {
    const start = new Date(r.slotStart).getTime();
    const end = new Date(r.slotEnd).getTime();
    const t = now.getTime();

    const phase: LivePhase =
      t < start ? 'starting_soon' : t < end ? 'in_progress' : 'ended';

    // Only presence around the session counts: opening the emailed link days
    // early isn't "joined" (and isn't "left" either).
    const window = sessionPresenceWindow(r.slotStart, r.slotEnd);
    const intervals: LiveInterval[] = clipToSessionWindow(
      Array.isArray(r.intervals) ? r.intervals : [],
      window,
    );
    const inWindow = (at: Date | string | null | undefined) => {
      const ms = toTime(at);
      return ms !== null &&
        ms >= window.from.getTime() &&
        ms <= window.to.getTime()
        ? at
        : null;
    };
    const mentor = livePresence(
      inWindow(r.mentorJoinedAt),
      intervals.filter((i) => i.participantRole === 'MENTOR'),
    );
    const student = livePresence(
      inWindow(r.studentJoinedAt),
      intervals.filter((i) => i.participantRole === 'STUDENT'),
    );
    const mentorJoined = mentor.joined;
    const studentJoined = student.joined;

    // Only while the session is running, and only once 5 min have passed.
    // notJoined lists people who have never joined (not people who left).
    const attentionWindowOpen =
      t >= start + ATTENTION_AFTER_START_MIN * MINUTE && t < end;
    const notJoined: Array<'mentor' | 'student'> = [];
    if (attentionWindowOpen) {
      if (!mentorJoined) notJoined.push('mentor');
      if (!studentJoined) notJoined.push('student');
    }

    const mentorLeft = mentorJoined && !mentor.inMeeting;
    const studentLeft = studentJoined && !student.inMeeting;

    // Someone who never joined, 5+ min in, outranks someone who left, so a
    // session on the attention list (needsAttention) always reads as one of
    // the three *_not_joined statuses.
    let joinStatus: LiveJoinStatus;
    if (phase !== 'in_progress') joinStatus = phase;
    else if (mentor.inMeeting && student.inMeeting) joinStatus = 'in_progress';
    else if (notJoined.length === 2) joinStatus = 'no_one_joined';
    else if (notJoined.includes('mentor')) joinStatus = 'mentor_not_joined';
    else if (notJoined.includes('student')) joinStatus = 'student_not_joined';
    else if (mentorLeft && studentLeft) joinStatus = 'both_left';
    else if (mentorLeft) joinStatus = 'mentor_left';
    else if (studentLeft) joinStatus = 'student_left';
    else joinStatus = 'waiting';

    return {
      bookingId: r.bookingId,
      bootcampId: r.bootcampId ?? null,
      bootcampName: r.bootcampName ?? null,
      batchName: r.batchName ?? null,
      topic: r.topic ?? null,
      slotStart: new Date(r.slotStart).toISOString(),
      slotEnd: new Date(r.slotEnd).toISOString(),
      phase,
      joinStatus,
      // Minutes since start (server clock); null before start. For a person
      // in notJoined this is how late they are.
      minutesSinceStart: t >= start ? Math.floor((t - start) / MINUTE) : null,
      lifecycleState: r.lifecycleState,
      // Participant link only. Admins join with their own name; the host
      // (start) link is never returned, so an admin is never taken for the
      // mentor. To join without registering or waiting, the page asks
      // POST .../:bookingId/join-link for the admin's own registrant link.
      meetingLink: r.meetingLink ?? null,
      // Per person: joined = joined at some point; inMeeting = in the meeting
      // now; joinedAt = first join; leftAt = last leave while not in it.
      mentor: {
        id: r.mentorId?.toString(),
        name: r.mentorName ?? null,
        email: r.mentorEmail ?? null,
        joined: mentor.joined,
        inMeeting: mentor.inMeeting,
        joinedAt: iso(mentor.joinedAt),
        leftAt: iso(mentor.leftAt),
      },
      student: {
        id: r.studentId?.toString(),
        name: r.studentName ?? null,
        email: r.studentEmail ?? null,
        joined: student.joined,
        inMeeting: student.inMeeting,
        joinedAt: iso(student.joinedAt),
        leftAt: iso(student.leftAt),
      },
      needsAttention: notJoined.length > 0,
      notJoined,
    };
  }

  /**
   * Super admins can view any organisation. Org admins only their own:
   * their roles come from the org on their token, so any other orgId is 403.
   */
  assertCanViewOrg(user: RequestUser, orgId: number) {
    this.assertIsAdmin(user, 'view live mentor sessions');
    this.assertCanActOnOrg(
      user,
      orgId,
      'You can only view live mentor sessions of your own organisation.',
    );
  }

  /**
   * One course's live sessions: admins and super admins (as assertCanViewOrg),
   * or Ops of the same organisation when that course's "View Mentorship"
   * setting is on. Mentorship must be on for the course. No other role.
   */
  async assertCanViewCourse(
    user: RequestUser,
    orgId: number,
    bootcampId: number,
  ) {
    const roles = Array.isArray(user?.roles) ? user.roles : [];
    const isAdmin = roles.includes('super_admin') || roles.includes('admin');
    if (!isAdmin && !roles.includes('ops')) {
      throw new ForbiddenException(
        'You do not have permission to view mentorship for this course.',
      );
    }
    this.assertCanActOnOrg(
      user,
      orgId,
      'You can only view live mentor sessions of your own organisation.',
    );
    await this.assertCourseHasMentorship(orgId, bootcampId);
    if (isAdmin) return;

    const [setting] = await db
      .select({ viewMentorship: zuvyBootcampType.viewMentorship })
      .from(zuvyBootcampType)
      .where(eq(zuvyBootcampType.bootcampId, bootcampId))
      .limit(1);
    if (setting?.viewMentorship !== true) {
      throw new ForbiddenException(
        'You do not have permission to view mentorship for this course.',
      );
    }
  }

  private assertIsAdmin(user: RequestUser, action: string) {
    const roles = Array.isArray(user?.roles) ? user.roles : [];
    if (roles.includes('super_admin') || roles.includes('admin')) return;
    throw new ForbiddenException(`Only admins can ${action}.`);
  }

  /** Call after assertIsAdmin. Super admins pass for any org. */
  private assertCanActOnOrg(user: RequestUser, orgId: number, message: string) {
    if (user.roles?.includes('super_admin')) return;
    if (user.orgId == null || Number(user.orgId) !== Number(orgId)) {
      throw new ForbiddenException(message);
    }
  }

  async assertCourseHasMentorship(orgId: number, bootcampId: number) {
    const [course] = await db
      .select({ id: zuvyBootcamps.id })
      .from(zuvyBootcamps)
      .where(
        and(
          eq(zuvyBootcamps.id, bootcampId),
          eq(zuvyBootcamps.organizationId, orgId),
        ),
      )
      .limit(1);
    if (!course) {
      throw new NotFoundException('Course not found in this organisation.');
    }

    const [enabled] = await db
      .select({ id: zuvyBootcampType.id })
      .from(zuvyBootcampType)
      .where(
        and(
          eq(zuvyBootcampType.bootcampId, bootcampId),
          eq(zuvyBootcampType.mentorshipEnabled, true),
        ),
      )
      .limit(1);
    if (!enabled) {
      throw new ForbiddenException(
        'Mentorship is not enabled for this course.',
      );
    }
  }

  private async orgHasMentorshipCourses(orgId: number) {
    const [row] = await db
      .select({ id: zuvyBootcampType.id })
      .from(zuvyBootcampType)
      .innerJoin(
        zuvyBootcamps,
        eq(zuvyBootcampType.bootcampId, zuvyBootcamps.id),
      )
      .where(
        and(
          eq(zuvyBootcamps.organizationId, orgId),
          eq(zuvyBootcampType.mentorshipEnabled, true),
        ),
      )
      .limit(1);
    return Boolean(row);
  }
}
