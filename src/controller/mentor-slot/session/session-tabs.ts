import { and, gt, inArray, lte, ne, SQL } from 'drizzle-orm';
import {
  zuvyMentorSlotAvailability,
  zuvyMentorSlotBooking,
} from '../../../../drizzle/schema';

/**
 * What the Upcoming and Ongoing tabs hold, for the lists and their counts.
 * Both need the booking's slot joined (zuvyMentorSlotAvailability).
 *
 * - Upcoming: not cancelled, not started yet.
 * - Ongoing: not cancelled, started and not ended yet (the session is
 *   happening now). Matched on the slot's times, not only the lifecycle,
 *   because the lifecycle job runs once a minute.
 *
 * The student's tabs keep a session with a pending reschedule request in
 * Upcoming; the mentor's keep it in Action needed only.
 */
export const STUDENT_ACTIVE_STATES = [
  'SCHEDULED',
  'RESCHEDULE_PENDING',
  'IN_PROGRESS',
];
export const MENTOR_ACTIVE_STATES = ['SCHEDULED', 'IN_PROGRESS'];

export function upcomingCondition(now: Date, states: string[]): SQL {
  return and(
    ne(zuvyMentorSlotBooking.status, 'cancelled'),
    inArray(zuvyMentorSlotBooking.sessionLifecycleState, states),
    gt(zuvyMentorSlotAvailability.slotStartDateTime, now),
  ) as SQL;
}

export function ongoingCondition(now: Date, states: string[]): SQL {
  return and(
    ne(zuvyMentorSlotBooking.status, 'cancelled'),
    inArray(zuvyMentorSlotBooking.sessionLifecycleState, states),
    lte(zuvyMentorSlotAvailability.slotStartDateTime, now),
    gt(zuvyMentorSlotAvailability.slotEndDateTime, now),
  ) as SQL;
}
