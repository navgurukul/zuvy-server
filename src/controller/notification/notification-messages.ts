/** The booking state an alert is checked against. */
export interface AlertBooking {
  status: string | null;
  lifecycleState: string | null;
  rescheduleStatus: string | null;
  slotStart: Date | string | null;
  /** When the booking's current (latest) reschedule request was made. */
  rescheduleRequestedAt?: Date | string | null;
}

// An alert is created with its request; one older than the current request
// by more than this belongs to an earlier, already answered request.
const SAME_REQUEST_TOLERANCE_MS = 60 * 1000;

/**
 * Whether an alert is about something that is over, so it should no longer
 * show as unread (the mentor dashboard banners and the bell count read the
 * unread ones):
 *  - BOOKING_CREATED ("your session with … starts …") and the session
 *    reminders: the session has started, finished or been cancelled.
 *  - RESCHEDULE_REQUEST: the request was answered, expired or the booking
 *    was cancelled, or a newer request replaced it.
 * Other alerts tell the person something happened and never expire. An alert
 * whose booking is gone is left as it is.
 */
export function isAlertExpired(
  type: string,
  booking: AlertBooking | null | undefined,
  now: Date,
  alertCreatedAt?: Date | string | null,
): boolean {
  if (!booking) return false;
  const cancelled =
    booking.status === 'cancelled' || booking.lifecycleState === 'CANCELLED';

  switch (type) {
    case 'BOOKING_CREATED':
    case 'SESSION_REMINDER':
    case 'SESSION_REMINDER_24H':
    case 'SESSION_REMINDER_1H': {
      if (cancelled) return true;
      if (
        booking.lifecycleState === 'COMPLETED' ||
        booking.lifecycleState === 'MISSED' ||
        booking.lifecycleState === 'IN_PROGRESS'
      ) {
        return true;
      }
      const start = booking.slotStart ? new Date(booking.slotStart) : null;
      return !!start && start.getTime() <= now.getTime();
    }
    case 'RESCHEDULE_REQUEST': {
      if (cancelled || booking.rescheduleStatus !== 'pending') return true;
      // A new request is pending: only its own alert is open. The alert of
      // an earlier request (already answered) stays read.
      const requestedAt = booking.rescheduleRequestedAt
        ? new Date(booking.rescheduleRequestedAt).getTime()
        : NaN;
      const createdAt = alertCreatedAt
        ? new Date(alertCreatedAt).getTime()
        : NaN;
      return (
        !Number.isNaN(requestedAt) &&
        !Number.isNaN(createdAt) &&
        createdAt < requestedAt - SAME_REQUEST_TOLERANCE_MS
      );
    }
    default:
      return false;
  }
}

/**
 * The reschedule request line in the notification list. Requests store the
 * new time and the mentor's reply-by deadline ("A student asked to move
 * their session to … Reply by …"): keep that and only put the student's
 * name in. Requests made before that were stored with an empty message, so
 * they keep the generic line.
 *
 * Kept apart from NotificationService (no database import) so it can be
 * unit-tested on its own.
 */
export function rescheduleRequestListMessage(
  stored: string,
  studentName: string | null | undefined,
): string {
  const prefix = 'A student ';
  if (stored) {
    return studentName && stored.startsWith(prefix)
      ? `${studentName} ${stored.slice(prefix.length)}`
      : stored;
  }
  return studentName
    ? `${studentName} requested to reschedule this mentorship session.`
    : stored;
}
