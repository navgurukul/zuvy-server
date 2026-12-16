import { mergeIntervalsToDurationSeconds } from '../../../services/attendance/attendance-duration-merge';

/* ==========================================================================
   Participant-wise attendance for mentor bookings.
   Pure and DB-free so the rules are unit-testable — see
   mentor-session-attendance.spec.ts.
========================================================================== */

export type ParticipantRole = 'MENTOR' | 'STUDENT' | 'UNMATCHED';

export type ParticipantAttendanceStatus =
  | 'ATTENDED'
  | 'ABSENT'
  | 'PENDING'
  | 'UNKNOWN'
  | 'NOT_APPLICABLE';

export type SessionAttendanceStatus =
  | 'BOTH_ATTENDED'
  | 'STUDENT_ONLY'
  | 'MENTOR_ONLY'
  | 'NONE_ATTENDED'
  | 'PENDING'
  | 'UNKNOWN'
  | 'NOT_APPLICABLE';

/** Subset of Zoom's payload.object.participant used for identity. */
export interface ZoomParticipant {
  user_id?: string | number | null;
  participant_uuid?: string | null;
  participant_user_id?: string | null;
  id?: string | null;
  email?: string | null;
}

/**
 * Stable key for one participant connection within a meeting instance:
 * participant_uuid when Zoom sends it, else the meeting-scoped user_id.
 */
export function getParticipantKey(participant: ZoomParticipant): string | null {
  const key = participant?.participant_uuid || participant?.user_id;
  return key === undefined || key === null || key === '' ? null : String(key);
}

const normalizeEmail = (email?: string | null) =>
  (email || '').trim().toLowerCase();

/**
 * Matches a Zoom participant to the booking's mentor or student using only
 * identity Zoom has verified:
 *  - MENTOR: the participant's Zoom user id equals the meeting host_id (the
 *    meeting is created under the mentor's own Zoom account), or the
 *    signed-in Zoom email equals the mentor's email.
 *  - STUDENT: the signed-in Zoom email equals the student's email.
 * Zoom only sends email for participants signed in to Zoom; display names
 * are never trusted. Anything else is UNMATCHED and never counted.
 */
export function resolveParticipantRole(
  participant: ZoomParticipant,
  hostId: string | null | undefined,
  mentorEmail: string | null | undefined,
  studentEmail: string | null | undefined,
): ParticipantRole {
  const zoomUserId = participant?.participant_user_id || participant?.id || '';
  const email = normalizeEmail(participant?.email);
  const mentor = normalizeEmail(mentorEmail);
  const student = normalizeEmail(studentEmail);

  if (
    (zoomUserId && hostId && zoomUserId === hostId) ||
    (email && email === mentor)
  ) {
    return 'MENTOR';
  }
  if (email && email === student) {
    return 'STUDENT';
  }
  return 'UNMATCHED';
}

export interface AttendanceInterval {
  participantRole: string;
  joinedAt: Date | null;
  leftAt: Date | null;
}

/**
 * Mentorship meetings can be joined at any time and students get the link by
 * email, so being in the meeting only counts around the session itself: from
 * 10 minutes before the start (when Join opens on screen) to 15 minutes after
 * the end. Opening the link two days early is not attendance.
 */
export const PRESENCE_BEFORE_START_MS = 10 * 60 * 1000;
export const PRESENCE_AFTER_END_MS = 15 * 60 * 1000;

export function sessionPresenceWindow(
  slotStart: Date | string,
  slotEnd: Date | string,
): { from: Date; to: Date } {
  return {
    from: new Date(new Date(slotStart).getTime() - PRESENCE_BEFORE_START_MS),
    to: new Date(new Date(slotEnd).getTime() + PRESENCE_AFTER_END_MS),
  };
}

const timeOf = (v: Date | string | null | undefined): number | null => {
  if (v === null || v === undefined) return null;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
};

/**
 * The intervals that overlap the session's presence window, with an early
 * join moved up to the window's start (someone who joined early and stayed
 * counts from then, not from when they first opened the link). Intervals that
 * ended before the window or began after it are dropped.
 */
export function clipToSessionWindow<
  T extends { joinedAt: Date | string | null; leftAt: Date | string | null },
>(intervals: T[], window: { from: Date; to: Date }): T[] {
  const from = window.from.getTime();
  const to = window.to.getTime();
  const out: T[] = [];
  for (const i of intervals) {
    const joined = timeOf(i.joinedAt);
    const left = timeOf(i.leftAt);
    if (joined === null && left === null) continue;
    if (left !== null && left < from) continue;
    if (joined !== null && joined > to) continue;
    out.push(
      joined !== null && joined < from ? { ...i, joinedAt: new Date(from) } : i,
    );
  }
  return out;
}

export interface ParticipantAttendance {
  status: ParticipantAttendanceStatus;
  joinedAt: Date | null;
  leftAt: Date | null;
  durationAttended: number | null; // minutes
  /** Whole minutes between the scheduled start and the first join; 0 if on time or early, null if never joined. */
  lateByMinutes: number | null;
}

/**
 * No product threshold exists for "late", so a join counts as late once it
 * is at least one whole minute after the scheduled start (lateByMinutes > 0).
 * The SQL attendance filter uses the same value.
 */
export const LATE_JOIN_THRESHOLD_MINUTES = 1;

export function computeLateByMinutes(
  joinedAt: Date | null,
  scheduledStart: Date | null,
): number | null {
  if (!joinedAt || !scheduledStart) return null;
  return Math.max(
    0,
    Math.floor((joinedAt.getTime() - scheduledStart.getTime()) / 60000),
  );
}

export interface BookingAttendanceContext {
  /** False for non-Zoom bookings or bookings without a Zoom meeting. */
  hasZoomMeeting: boolean;
  isCancelled: boolean;
  /** Latest verified meeting.ended for this booking's meeting, if any. */
  meetingEndedAt: Date | null;
  now: Date;
  /** Booking's scheduled slot start, used for lateByMinutes. */
  scheduledStart: Date | null;
  /** Booking's scheduled slot end; with the start, limits counted presence to the session (clipToSessionWindow). */
  scheduledEnd?: Date | null;
}

/**
 * The meeting counts as ended only on a verified meeting.ended webhook that
 * is not older than the latest join (a meeting restarted after ending is
 * running again). No time-based guess is ever used.
 */
function isMeetingEnded(
  intervals: AttendanceInterval[],
  meetingEndedAt: Date | null,
): boolean {
  if (!meetingEndedAt) return false;
  const latestJoin = intervals.reduce<number>(
    (max, i) => (i.joinedAt ? Math.max(max, i.joinedAt.getTime()) : max),
    -Infinity,
  );
  return meetingEndedAt.getTime() >= latestJoin;
}

function summarizeRole(
  intervals: AttendanceInterval[],
  ended: boolean,
  ctx: BookingAttendanceContext,
): Omit<ParticipantAttendance, 'status' | 'lateByMinutes'> {
  // An interval still open is counted up to the meeting end, or up to now
  // while the meeting is running.
  const openEnd = ended && ctx.meetingEndedAt ? ctx.meetingEndedAt : ctx.now;

  const joins = intervals
    .filter((i) => i.joinedAt)
    .map((i) => i.joinedAt!.getTime());
  const hasOpen = intervals.some((i) => i.joinedAt && !i.leftAt);
  const leaves = intervals
    .filter((i) => i.leftAt)
    .map((i) => i.leftAt!.getTime());
  if (hasOpen) leaves.push(openEnd.getTime());

  const seconds = mergeIntervalsToDurationSeconds(
    intervals
      .filter((i) => i.joinedAt)
      .map((i) => ({
        joinTime: i.joinedAt!.toISOString(),
        leaveTime: (i.leftAt ?? openEnd).toISOString(),
      })),
  );

  return {
    joinedAt: joins.length ? new Date(Math.min(...joins)) : null,
    // Still in the meeting → no leave time yet.
    leftAt:
      (hasOpen && !ended) || !leaves.length
        ? null
        : new Date(Math.max(...leaves)),
    durationAttended: Math.floor(seconds / 60),
  };
}

const EMPTY = {
  joinedAt: null,
  leftAt: null,
  durationAttended: null,
  lateByMinutes: null,
};

export function summarizeBookingAttendance(
  allIntervals: AttendanceInterval[],
  ctx: BookingAttendanceContext,
): {
  attendanceStatus: SessionAttendanceStatus;
  studentAttendance: ParticipantAttendance;
  mentorAttendance: ParticipantAttendance;
} {
  const window =
    ctx.scheduledStart && ctx.scheduledEnd
      ? sessionPresenceWindow(ctx.scheduledStart, ctx.scheduledEnd)
      : null;
  const intervals = window
    ? clipToSessionWindow(allIntervals, window)
    : allIntervals;
  // A run that ended before the session's window (someone opened the link
  // early) doesn't end the session itself.
  const meetingEndedAt =
    window && ctx.meetingEndedAt && ctx.meetingEndedAt < window.from
      ? null
      : ctx.meetingEndedAt;
  const ended = isMeetingEnded(intervals, meetingEndedAt);

  const forRole = (role: ParticipantRole): ParticipantAttendance => {
    const own = intervals.filter((i) => i.participantRole === role);
    if (own.length) {
      const summary = summarizeRole(own, ended, { ...ctx, meetingEndedAt });
      return {
        status: 'ATTENDED',
        ...summary,
        lateByMinutes: computeLateByMinutes(
          summary.joinedAt,
          ctx.scheduledStart,
        ),
      };
    }
    if (!ctx.hasZoomMeeting) return { status: 'NOT_APPLICABLE', ...EMPTY };
    if (!ended) {
      const cancelledUnused = ctx.isCancelled && !intervals.length;
      return {
        status: cancelledUnused ? 'NOT_APPLICABLE' : 'PENDING',
        ...EMPTY,
      };
    }
    // A meeting Zoom reports as ended had at least one participant. If none
    // was captured at all, participant data is missing (e.g. a session from
    // before tracking existed) — never report that as ABSENT.
    if (!allIntervals.length) return { status: 'UNKNOWN', ...EMPTY };
    return { status: 'ABSENT', ...EMPTY, durationAttended: 0 };
  };

  const studentAttendance = forRole('STUDENT');
  const mentorAttendance = forRole('MENTOR');

  return {
    attendanceStatus: combineStatus(
      studentAttendance.status,
      mentorAttendance.status,
    ),
    studentAttendance,
    mentorAttendance,
  };
}

function combineStatus(
  student: ParticipantAttendanceStatus,
  mentor: ParticipantAttendanceStatus,
): SessionAttendanceStatus {
  if (student === 'ATTENDED' && mentor === 'ATTENDED') return 'BOTH_ATTENDED';
  if (student === 'ATTENDED' && mentor === 'ABSENT') return 'STUDENT_ONLY';
  if (mentor === 'ATTENDED' && student === 'ABSENT') return 'MENTOR_ONLY';
  if (student === 'ABSENT' && mentor === 'ABSENT') return 'NONE_ATTENDED';
  if (student === 'PENDING' || mentor === 'PENDING') return 'PENDING';
  if (student === 'UNKNOWN' || mentor === 'UNKNOWN') return 'UNKNOWN';
  return 'NOT_APPLICABLE';
}
