import { SQL, sql } from 'drizzle-orm';

import { zuvyMentorSlotBooking } from '../../../../drizzle/schema';
import { RECORDING_FAILED, RECORDING_GRACE_MS } from '../session/session-card';

/* ==========================================================================
   One status per session for the admin pages (course tab, org page, CSV),
   with the same rules as the mentor Sessions page (session.service.ts):
     cancelled      the booking is cancelled
     completed      lifecycle COMPLETED
     missed         lifecycle MISSED (the "No-shows" filter)
     action_needed  a reschedule request waits for the mentor
     upcoming       everything else: scheduled, or happening now
   Every session has exactly one, so the status filters add up to All and
   the summary cards always match the table.
========================================================================== */

export const ADMIN_SESSION_STATUSES = [
  'upcoming',
  'action_needed',
  'completed',
  'missed',
  'cancelled',
] as const;
export type AdminSessionStatus = (typeof ADMIN_SESSION_STATUSES)[number];

/** Filter values: the statuses, plus `no_show` (the filter name for Missed). */
export const ADMIN_STATUS_FILTERS = [
  ...ADMIN_SESSION_STATUSES,
  'no_show',
] as const;
export type AdminStatusFilter = (typeof ADMIN_STATUS_FILTERS)[number];

export const ADMIN_SESSION_STATUS_LABELS: Record<AdminSessionStatus, string> = {
  upcoming: 'Upcoming',
  action_needed: 'Action needed',
  completed: 'Completed',
  missed: 'Missed',
  cancelled: 'Cancelled',
};

/** The status a filter value selects, or null if it isn't a status filter. */
export function statusOfFilter(
  value: string | null | undefined,
): AdminSessionStatus | null {
  if (!value) return null;
  const v = value.trim().toLowerCase();
  if (v === 'no_show' || v === 'no-show' || v === 'noshow') return 'missed';
  if (v === 'action-needed') return 'action_needed';
  return (ADMIN_SESSION_STATUSES as readonly string[]).includes(v)
    ? (v as AdminSessionStatus)
    : null;
}

const b = zuvyMentorSlotBooking;

/** The session's status, in SQL (for filters and counts). */
export const sessionStatusSql = sql<AdminSessionStatus>`(CASE
  WHEN COALESCE(${b.status}, '') = 'cancelled' OR COALESCE(${b.sessionLifecycleState}, '') = 'CANCELLED' THEN 'cancelled'
  WHEN ${b.sessionLifecycleState} = 'COMPLETED' THEN 'completed'
  WHEN ${b.sessionLifecycleState} = 'MISSED' THEN 'missed'
  WHEN ${b.rescheduleStatus} = 'pending' AND ${b.sessionLifecycleState} = 'RESCHEDULE_PENDING' THEN 'action_needed'
  ELSE 'upcoming'
END)`;

export const sessionStatusIs = (status: AdminSessionStatus): SQL =>
  sql`${sessionStatusSql} = ${status}`;

/** The same rules as sessionStatusSql, for one row already loaded. */
export function sessionStatusOf(r: {
  status?: string | null;
  lifecycleState?: string | null;
  rescheduleStatus?: string | null;
}): AdminSessionStatus {
  if (r.status === 'cancelled' || r.lifecycleState === 'CANCELLED') {
    return 'cancelled';
  }
  if (r.lifecycleState === 'COMPLETED') return 'completed';
  if (r.lifecycleState === 'MISSED') return 'missed';
  if (
    r.rescheduleStatus === 'pending' &&
    r.lifecycleState === 'RESCHEDULE_PENDING'
  ) {
    return 'action_needed';
  }
  return 'upcoming';
}

/* ==========================================================================
   Recording status for the admin pages: ready | processing | unavailable |
   not_applicable. Same recording rules as the student and mentor cards
   (session-card.ts recordingState).
========================================================================== */

export type AdminRecordingStatus =
  | 'ready'
  | 'processing'
  | 'unavailable'
  | 'not_applicable';

/** The worker status of the final upload: a Watch link exists. */
export const RECORDING_READY_STATUS = 'COMPLETED';

export function adminRecordingStatus(
  r: {
    sessionStatus: AdminSessionStatus;
    slotEnd: Date | null;
    hasZoomMeeting: boolean;
    /** The session's best recording row (ready one first), if any. */
    recording: { status: string | null; url: string | null } | null;
  },
  now: Date,
): AdminRecordingStatus {
  const rec = r.recording;
  if (rec?.status === RECORDING_READY_STATUS && rec.url) return 'ready';

  // Not held (yet): nothing to watch. The screen tells "appears after the
  // session" apart from "not held" by the session's time and status.
  if (r.sessionStatus === 'cancelled') return 'not_applicable';
  if (!r.slotEnd || now.getTime() < r.slotEnd.getTime()) {
    return 'not_applicable';
  }
  if (!r.hasZoomMeeting && !rec) return 'not_applicable';

  if (rec && !RECORDING_FAILED.has(String(rec.status))) return 'processing';
  if (rec) return 'unavailable';

  // No recording row yet: Zoom can take a while to hand it over.
  if (now.getTime() - r.slotEnd.getTime() < RECORDING_GRACE_MS) {
    // A missed session may have had nobody in it to record.
    return r.sessionStatus === 'missed' ? 'not_applicable' : 'processing';
  }
  return r.sessionStatus === 'missed' ? 'not_applicable' : 'unavailable';
}

/* ==========================================================================
   Mentor feedback form: { notes, areasOfImprovement }.
========================================================================== */

export function mentorFeedbackParts(fb: unknown): {
  notes: string | null;
  areasToImprove: string | null;
} {
  if (!fb || typeof fb !== 'object') {
    return {
      notes: typeof fb === 'string' && fb.trim() ? fb : null,
      areasToImprove: null,
    };
  }
  const o = fb as Record<string, unknown>;
  const text = (v: unknown) =>
    typeof v === 'string' && v.trim() ? v.trim() : null;
  return {
    notes: text(o.notes) ?? text(o.comment) ?? text(o.comments),
    areasToImprove: text(o.areasOfImprovement) ?? text(o.areasToImprove),
  };
}
