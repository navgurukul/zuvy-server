import { Injectable, Logger } from '@nestjs/common';
import {
  and,
  desc,
  eq,
  isNotNull,
  isNull,
  lte,
  gte,
  or,
  sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import { db } from '../../db';
import {
  users,
  zuvyMentorSessionAttendanceIntervals,
  zuvyMentorSlotAvailability,
  zuvyMentorSlotBooking,
} from '../../../drizzle/schema';
import {
  getParticipantKey,
  resolveParticipantRole,
  sessionPresenceWindow,
} from '../../controller/mentor-slot/attendance/mentor-session-attendance';

export const PARTICIPANT_JOINED_EVENT = 'meeting.participant_joined';
export const PARTICIPANT_LEFT_EVENT = 'meeting.participant_left';

// drizzle's inferred types for this table leave out its timestamp columns
// (as for the other tables here), so joined_at / left_at writes need a cast.
type IntervalRow = typeof zuvyMentorSessionAttendanceIntervals.$inferInsert;
type IntervalInsert = Partial<IntervalRow>;

const mentorUser = alias(users, 'mentor_user');
const studentUser = alias(users, 'student_user');

/**
 * Records mentor-booking participant join/leave intervals from Zoom
 * meeting.participant_joined / meeting.participant_left webhooks.
 *
 * Idempotent: a repeated join is a no-op (unique booking + instance +
 * participant + joined_at), a repeated leave finds its interval already
 * closed. A leave that arrives before its join (Zoom retries can reorder
 * deliveries) is stored with joined_at NULL and completed by the join.
 * Meetings that are not a mentor booking (e.g. class sessions) are ignored.
 *
 * One participant's events are handled one at a time (a transaction-scoped
 * advisory lock on booking + participant): Zoom can deliver a join and its
 * leave almost together, and two handlers doing "look up, then insert" at
 * once would each miss the other's row and leave an unpaired interval that
 * reads as "in the meeting" for ever.
 */
@Injectable()
export class MentorParticipantAttendanceService {
  private readonly logger = new Logger(MentorParticipantAttendanceService.name);

  /** Returns 'IGNORED' when the event does not belong to a mentor booking. */
  async handleParticipantEvent(
    event: string,
    payload: any,
  ): Promise<'PROCESSED' | 'IGNORED'> {
    const object = payload?.object || {};
    const participant = object.participant || {};
    const meetingId = object.id?.toString();
    const meetingUuid: string | undefined = object.uuid;
    const participantKey = getParticipantKey(participant);

    if (!meetingId || !meetingUuid || !participantKey) return 'IGNORED';

    // Same booking ↔ Zoom meeting mapping used by recording.completed.
    const cleanId = meetingId.replace(/\D/g, '');
    const [booking] = await db
      .select({
        id: zuvyMentorSlotBooking.id,
        mentorUserId: zuvyMentorSlotBooking.mentorUserId,
        studentUserId: zuvyMentorSlotBooking.studentUserId,
        mentorEmail: mentorUser.email,
        studentEmail: studentUser.email,
        slotStart: zuvyMentorSlotAvailability.slotStartDateTime,
        slotEnd: zuvyMentorSlotAvailability.slotEndDateTime,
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
        mentorUser,
        eq(mentorUser.id, zuvyMentorSlotBooking.mentorUserId),
      )
      .leftJoin(
        studentUser,
        eq(studentUser.id, zuvyMentorSlotBooking.studentUserId),
      )
      .where(
        or(
          eq(zuvyMentorSlotBooking.zoomMeetingId, meetingId),
          sql`REPLACE(${zuvyMentorSlotBooking.zoomMeetingId}, ' ', '') = ${cleanId}`,
        ),
      )
      .limit(1);

    if (!booking) return 'IGNORED';

    const role = resolveParticipantRole(
      participant,
      object.host_id,
      booking.mentorEmail,
      booking.studentEmail,
    );
    if (role === 'UNMATCHED') {
      this.logger.warn(
        `Unmatched participant in mentor booking ${booking.id} (meeting ${meetingId})`,
      );
    }

    if (
      event !== PARTICIPANT_JOINED_EVENT &&
      event !== PARTICIPANT_LEFT_EVENT
    ) {
      return 'IGNORED';
    }

    return db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`mentor-interval:${booking.id}:${participantKey}`}))`,
      );
      return this.applyParticipantEvent(
        tx,
        event,
        participant,
        booking,
        role,
        participantKey,
      );
    });
  }

  private async applyParticipantEvent(
    tx: any,
    event: string,
    participant: any,
    booking: {
      id: number;
      slotStart: Date | null;
      slotEnd: Date | null;
    },
    role: string,
    participantKey: string,
  ): Promise<'PROCESSED' | 'IGNORED'> {
    const sameParticipant = and(
      eq(zuvyMentorSessionAttendanceIntervals.bookingId, booking.id),
      eq(
        zuvyMentorSessionAttendanceIntervals.zoomParticipantKey,
        participantKey,
      ),
    );

    if (event === PARTICIPANT_JOINED_EVENT) {
      const joinedAt = new Date(participant.join_time);
      if (Number.isNaN(joinedAt.getTime())) return 'IGNORED';

      // Leave delivered first → complete that interval.
      const [orphanLeave] = await tx
        .select({
          id: zuvyMentorSessionAttendanceIntervals.id,
          leftAt: zuvyMentorSessionAttendanceIntervals.leftAt,
        })
        .from(zuvyMentorSessionAttendanceIntervals)
        .where(
          and(
            sameParticipant,
            isNull(zuvyMentorSessionAttendanceIntervals.joinedAt),
            gte(zuvyMentorSessionAttendanceIntervals.leftAt, joinedAt),
          ),
        )
        .orderBy(zuvyMentorSessionAttendanceIntervals.leftAt)
        .limit(1);

      if (orphanLeave) {
        await tx
          .update(zuvyMentorSessionAttendanceIntervals)
          .set({ joinedAt } as IntervalInsert)
          .where(eq(zuvyMentorSessionAttendanceIntervals.id, orphanLeave.id));
        await this.recordEarlyJoinThatStayed(
          tx,
          booking,
          role,
          joinedAt,
          new Date(orphanLeave.leftAt),
        );
        return 'PROCESSED';
      }

      await tx
        .insert(zuvyMentorSessionAttendanceIntervals)
        .values({
          bookingId: booking.id,
          participantRole: role,
          zoomParticipantKey: participantKey,
          joinedAt,
        } as IntervalRow)
        .onConflictDoNothing();
      return 'PROCESSED';
    }

    if (event === PARTICIPANT_LEFT_EVENT) {
      const leftAt = new Date(participant.leave_time);
      if (Number.isNaN(leftAt.getTime())) return 'IGNORED';

      const [open] = await tx
        .select({
          id: zuvyMentorSessionAttendanceIntervals.id,
          joinedAt: zuvyMentorSessionAttendanceIntervals.joinedAt,
        })
        .from(zuvyMentorSessionAttendanceIntervals)
        .where(
          and(
            sameParticipant,
            isNotNull(zuvyMentorSessionAttendanceIntervals.joinedAt),
            isNull(zuvyMentorSessionAttendanceIntervals.leftAt),
            lte(zuvyMentorSessionAttendanceIntervals.joinedAt, leftAt),
          ),
        )
        .orderBy(desc(zuvyMentorSessionAttendanceIntervals.joinedAt))
        .limit(1);

      if (open) {
        await tx
          .update(zuvyMentorSessionAttendanceIntervals)
          .set({ leftAt } as IntervalInsert)
          .where(eq(zuvyMentorSessionAttendanceIntervals.id, open.id));
        await this.recordEarlyJoinThatStayed(
          tx,
          booking,
          role,
          open.joinedAt ? new Date(open.joinedAt) : null,
          leftAt,
        );
        return 'PROCESSED';
      }

      // Duplicate delivery of a leave already recorded → nothing to do.
      const [already] = await tx
        .select({ id: zuvyMentorSessionAttendanceIntervals.id })
        .from(zuvyMentorSessionAttendanceIntervals)
        .where(
          and(
            sameParticipant,
            eq(zuvyMentorSessionAttendanceIntervals.leftAt, leftAt),
          ),
        )
        .limit(1);
      if (already) return 'PROCESSED';

      await tx.insert(zuvyMentorSessionAttendanceIntervals).values({
        bookingId: booking.id,
        participantRole: role,
        zoomParticipantKey: participantKey,
        joinedAt: null,
        leftAt,
      } as IntervalRow);
      return 'PROCESSED';
    }

    return 'IGNORED';
  }

  /**
   * The booking's first-join time is only set for joins inside the session's
   * window (MentorJoinService). Someone who opened the link early and stayed
   * into the session sends no second join, so when they leave, their
   * presence from the window's start is recorded as their first join.
   */
  private async recordEarlyJoinThatStayed(
    tx: any,
    booking: { id: number; slotStart: Date | null; slotEnd: Date | null },
    role: string,
    joinedAt: Date | null,
    leftAt: Date,
  ) {
    if (role !== 'MENTOR' && role !== 'STUDENT') return;
    if (!joinedAt || !booking.slotStart || !booking.slotEnd) return;
    const { from } = sessionPresenceWindow(booking.slotStart, booking.slotEnd);
    if (joinedAt >= from || leftAt < from) return;
    const column =
      role === 'MENTOR'
        ? zuvyMentorSlotBooking.mentorJoinedAt
        : zuvyMentorSlotBooking.studentJoinedAt;
    await tx
      .update(zuvyMentorSlotBooking)
      .set({
        [role === 'MENTOR' ? 'mentorJoinedAt' : 'studentJoinedAt']:
          sql`COALESCE(${column}, ${from.toISOString()}::timestamptz)`,
      } as any)
      .where(eq(zuvyMentorSlotBooking.id, booking.id));
  }
}
