import { Injectable, Logger } from '@nestjs/common';
import { alias } from 'drizzle-orm/pg-core';
import { eq, or, sql } from 'drizzle-orm';
import { db } from '../../db';
import {
  users,
  zuvyMentorSlotAvailability,
  zuvyMentorSlotBooking,
} from '../../../drizzle/schema';
import {
  resolveParticipantRole,
  sessionPresenceWindow,
} from '../../controller/mentor-slot/attendance/mentor-session-attendance';

export type JoinRole = 'mentor' | 'student' | null;

export interface ZoomParticipant {
  id?: string; // Zoom user id (empty for guests)
  user_id?: string; // per-meeting participant id
  user_name?: string;
  email?: string;
  join_time?: string;
}

/**
 * Who a Zoom participant is in a mentor booking. Same rule as the attendance
 * intervals (resolveParticipantRole), so Live now and admin attendance always
 * agree on who the student is:
 * - mentor: the meeting host (the mentor opens the start link, signed in as
 *   the pooled licence account, so their email won't match), or the mentor's
 *   email. Only the mentor ever gets the start link (getMentorJoinLink).
 * - student: the student's email. Students are registered on the meeting at
 *   booking, so Zoom always reports their email; display names are never
 *   trusted (a guest typing the student's name isn't the student).
 * - anyone else (an admin, a guest): null, never counted.
 */
export function classifyParticipant(
  participant: ZoomParticipant,
  hostId: string | undefined,
  booking: { mentorEmail?: string | null; studentEmail?: string | null },
): JoinRole {
  const role = resolveParticipantRole(
    participant,
    hostId,
    booking.mentorEmail,
    booking.studentEmail,
  );
  return role === 'MENTOR' ? 'mentor' : role === 'STUDENT' ? 'student' : null;
}

@Injectable()
export class MentorJoinService {
  private readonly logger = new Logger(MentorJoinService.name);

  /**
   * Handles meeting.participant_joined. Stores the first join time of the
   * mentor or student on the mentor booking for this meeting, for joins inside
   * the session's window only (sessionPresenceWindow): the meeting opens any
   * time and the student has the link by email, so an early click isn't
   * attendance. Someone who joins early and stays is recorded when they leave
   * (MentorParticipantAttendanceService). Returns false when the meeting isn't
   * a mentor booking.
   */
  async recordParticipantJoined(payload: any): Promise<boolean> {
    const meeting = payload?.object || {};
    const meetingId = meeting.id?.toString();
    const participant: ZoomParticipant = meeting.participant || {};
    if (!meetingId) return false;

    const cleanId = meetingId.replace(/\D/g, '');
    const mentorUser = alias(users, 'mentor_user');
    const studentUser = alias(users, 'student_user');

    const [booking] = await db
      .select({
        id: zuvyMentorSlotBooking.id,
        mentorEmail: mentorUser.email,
        studentEmail: studentUser.email,
        slotStart: zuvyMentorSlotAvailability.slotStartDateTime,
        slotEnd: zuvyMentorSlotAvailability.slotEndDateTime,
      })
      .from(zuvyMentorSlotBooking)
      .leftJoin(
        zuvyMentorSlotAvailability,
        eq(
          zuvyMentorSlotBooking.slotAvailabilityId,
          zuvyMentorSlotAvailability.id,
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
      .where(
        or(
          eq(zuvyMentorSlotBooking.zoomMeetingId, meetingId),
          sql`REPLACE(${zuvyMentorSlotBooking.zoomMeetingId}, ' ', '') = ${cleanId}`,
        ),
      )
      .limit(1);

    if (!booking) return false;

    const role = classifyParticipant(participant, meeting.host_id, booking);
    if (!role) {
      this.logger.log(
        `Zoom join on booking ${booking.id} by someone who is not the mentor or student (${participant.user_name || 'unknown'}); ignored`,
      );
      return true;
    }

    const parsed = participant.join_time
      ? new Date(participant.join_time)
      : null;
    const joinedAt = parsed && !isNaN(parsed.getTime()) ? parsed : new Date();

    if (booking.slotStart && booking.slotEnd) {
      const { from, to } = sessionPresenceWindow(
        booking.slotStart,
        booking.slotEnd,
      );
      if (joinedAt < from || joinedAt > to) {
        this.logger.log(
          `Booking ${booking.id}: ${role} joined at ${joinedAt.toISOString()}, outside the session window; not counted as joining`,
        );
        return true;
      }
    }

    // Keep the first join only; rejoins and replays change nothing.
    const column =
      role === 'mentor'
        ? zuvyMentorSlotBooking.mentorJoinedAt
        : zuvyMentorSlotBooking.studentJoinedAt;
    await db
      .update(zuvyMentorSlotBooking)
      .set({
        [role === 'mentor' ? 'mentorJoinedAt' : 'studentJoinedAt']:
          sql`COALESCE(${column}, ${joinedAt.toISOString()}::timestamptz)`,
        updatedAt: new Date(),
      } as any)
      .where(eq(zuvyMentorSlotBooking.id, booking.id));

    this.logger.log(
      `Booking ${booking.id}: ${role} joined at ${joinedAt.toISOString()}`,
    );
    return true;
  }
}
