/* ==========================================================================
   Server-written CSV for the mentorship "Download CSV" files (organisation
   page and course tab), so the browser downloads a file instead of loading
   every session to build one. Pure: unit-tested in export-csv.util.spec.ts.
========================================================================== */

import {
  ADMIN_SESSION_STATUS_LABELS,
  AdminSessionStatus,
} from './session-status';

export const CSV_CONTENT_TYPE = 'text/csv; charset=utf-8';

export interface CsvColumn {
  key: string;
  label: string;
}

/**
 * Columns of both Download CSV files: key in each row -> column title.
 * Order as in the C3 design: the main columns, then "also included, to the
 * right".
 */
export const EXPORT_COLUMNS = [
  { key: 'bookingId', label: 'Booking ID' },
  { key: 'course', label: 'Course' },
  { key: 'batch', label: 'Batch' },
  { key: 'mentorName', label: 'Mentor name' },
  { key: 'mentorEmail', label: 'Mentor email' },
  { key: 'studentName', label: 'Student name' },
  { key: 'studentEmail', label: 'Student email' },
  { key: 'creditsUsed', label: 'Credits used' },
  { key: 'creditsLeft', label: 'Credits left' },
  { key: 'sessionDate', label: 'Session date' },
  { key: 'start', label: 'Start' },
  { key: 'end', label: 'End' },
  { key: 'status', label: 'Status' },
  { key: 'joinStatus', label: 'Join status' },
  { key: 'mentorJoinedAt', label: 'Mentor joined at' },
  { key: 'studentJoinedAt', label: 'Student joined at' },
  { key: 'mentorRating', label: 'Mentor rating' },
  { key: 'studentRating', label: 'Student rating' },
  { key: 'recordingUrl', label: 'Recording URL' },
  { key: 'bookedAt', label: 'Booked at' },
  { key: 'cancelledBy', label: 'Cancelled by' },
  { key: 'cancellationAskedBy', label: 'Cancel requested by' },
  { key: 'cancellationCategory', label: 'Cancel reason' },
  { key: 'cancellationReason', label: 'Cancellation note' },
  { key: 'recordingStatus', label: 'Recording status' },
  { key: 'mentorNotes', label: 'Mentor notes' },
  { key: 'areasToImprove', label: 'Areas to improve' },
  { key: 'studentFeedback', label: 'Student feedback' },
] as const;

const TZ = 'Asia/Kolkata';

/** "admin" is how the server records an Ops cancellation. */
const WHO_LABEL: Record<string, string> = {
  admin: 'Ops',
  ops: 'Ops',
  mentor: 'Mentor',
  student: 'Student',
};
const WHO_COLUMNS = new Set(['cancelledBy', 'cancellationAskedBy']);

/** A cell as text, as it appears in the file. */
export function exportCellText(
  row: Record<string, unknown>,
  key: string,
): string {
  const value = row[key];
  if (value === null || value === undefined) return '';
  const text = String(value);
  return WHO_COLUMNS.has(key) ? (WHO_LABEL[text.toLowerCase()] ?? text) : text;
}

/**
 * Quoted CSV cell. Text starting with = + - @ (or a tab/return) gets a
 * leading apostrophe so Sheets/Excel show it instead of running it as a
 * formula: feedback and names are typed by users.
 */
function csvCell(text: string): string {
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/**
 * The whole file: header row of labels, one row per session in column order,
 * CRLF line ends, and a UTF-8 BOM so Excel reads names with accents and ₹.
 */
export function toCsv(
  columns: readonly CsvColumn[],
  rows: Record<string, unknown>[],
): string {
  const lines = [columns.map((c) => csvCell(c.label)).join(',')];
  for (const row of rows) {
    lines.push(
      columns.map((c) => csvCell(exportCellText(row, c.key))).join(','),
    );
  }
  return `﻿${lines.join('\r\n')}`;
}

/** Content-Disposition for a download, ASCII fallback plus the UTF-8 name. */
export function attachmentHeader(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

const asDate = (v: unknown): Date | null => {
  if (!v) return null;
  const d = new Date(v as string);
  return Number.isNaN(d.getTime()) ? null : d;
};
/** "2026-10-18" in IST. */
export const istDate = (v: unknown) =>
  asDate(v)?.toLocaleDateString('en-CA', { timeZone: TZ }) ?? '';
/** "18:05" in IST. */
export const istTime = (v: unknown) =>
  asDate(v)?.toLocaleTimeString('en-GB', {
    timeZone: TZ,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }) ?? '';
/** "2026-10-18 18:05" in IST, which Sheets reads as a date-time. */
export const istDateTime = (v: unknown) =>
  asDate(v) ? `${istDate(v)} ${istTime(v)}` : '';

type Attendance = {
  status?: string | null;
  joinedAt?: string | Date | null;
  lateByMinutes?: number | null;
} | null;

/** The course tab's attendance label (same wording as its bookings table). */
export function attendanceLabel(session: {
  attendanceStatus?: string | null;
  lifecycleState?: string | null;
  studentAttendance?: Attendance;
  mentorAttendance?: Attendance;
}): string {
  const combined = (session.attendanceStatus || '').toUpperCase();
  const lifecycle = (session.lifecycleState || '').toUpperCase();
  const lateBy = Math.max(
    session.studentAttendance?.lateByMinutes || 0,
    session.mentorAttendance?.lateByMinutes || 0,
  );
  switch (combined) {
    case 'BOTH_ATTENDED':
      return lateBy > 0 ? `Joined late (${lateBy} min)` : 'Both joined';
    case 'STUDENT_ONLY':
      return 'Mentor no-show';
    case 'MENTOR_ONLY':
      return 'Student no-show';
    case 'NONE_ATTENDED':
      return 'Both no-show';
    case 'NOT_APPLICABLE':
      return '—';
    case 'UNKNOWN':
      return 'Not tracked';
    default:
      return lifecycle.includes('PROGRESS') ? 'In progress' : 'Scheduled';
  }
}

const feedbackNotes = (f: unknown): string | null =>
  typeof f === 'string' ? f : ((f as { notes?: string } | null)?.notes ?? null);

/**
 * One course-tab session (the /course-admin list shape) as a row keyed like
 * EXPORT_COLUMNS, so both files have the same columns, IST times and labels.
 */
export function courseSessionToExportRow(s: any): Record<string, unknown> {
  const mentorFeedback =
    s.mentorFeedback && typeof s.mentorFeedback === 'object'
      ? s.mentorFeedback
      : null;
  return {
    bookingId: s.bookingId,
    course: s.courseName ?? null,
    batch: s.batchName ?? null,
    mentorName: s.mentor?.name ?? null,
    mentorEmail: s.mentor?.email ?? null,
    studentName: s.student?.name ?? null,
    studentEmail: s.student?.email ?? null,
    creditsUsed: s.creditsUsed ?? null,
    creditsLeft: s.creditsLeft ?? null,
    sessionDate: istDate(s.slotStart),
    start: istTime(s.slotStart),
    end: istTime(s.slotEnd),
    status:
      ADMIN_SESSION_STATUS_LABELS[s.sessionStatus as AdminSessionStatus] ??
      s.sessionStatus ??
      null,
    joinStatus: attendanceLabel(s),
    mentorJoinedAt: istDateTime(s.mentorAttendance?.joinedAt),
    studentJoinedAt: istDateTime(s.studentAttendance?.joinedAt),
    mentorRating: s.mentorRating ?? null,
    studentRating: s.studentRating ?? null,
    recordingUrl: s.recordingUrl ?? null,
    bookedAt: istDateTime(s.bookedAt),
    cancelledBy: s.cancelledBy ?? null,
    cancellationAskedBy: s.cancellationAskedBy ?? null,
    cancellationCategory: s.cancellationCategory ?? null,
    cancellationReason: s.cancellationReason ?? null,
    recordingStatus: s.recordingStatus ?? null,
    mentorNotes: s.mentorNotes ?? mentorFeedback?.notes ?? null,
    areasToImprove:
      s.areasToImprove ?? mentorFeedback?.areasOfImprovement ?? null,
    studentFeedback: feedbackNotes(s.studentFeedback),
  };
}
