import { Injectable } from '@nestjs/common';
import { and, eq, inArray, ne, notExists, sql } from 'drizzle-orm';
import { db } from '../../../db';
import {
  zuvyMentorSessionAttendance,
  zuvyMentorSlotAvailability,
  zuvyMentorSlotBooking,
  zuvyStudentBookingMetrics,
} from '../../../../drizzle/schema';
import { MentorshipConfig } from './mentorship-config.service';
import {
  CreditState,
  CreditUsage,
  computeCreditState,
} from './mentorship-rules';

const usageColumns = {
  used: sql<number>`count(*)::int`,
  latestMs: sql<
    string | null
  >`(extract(epoch from max(${zuvyMentorSlotAvailability.slotStartDateTime})) * 1000)::bigint`,
};

function toUsage(
  row: { used?: number | string; latestMs?: string | null } | undefined,
): CreditUsage {
  return {
    creditsUsed: Number(row?.used ?? 0),
    latestSessionStart:
      row?.latestMs != null ? new Date(Number(row.latestMs)) : null,
  };
}

/** A booking that uses a credit (see the class comment). */
function usesCredit(executor: any, config: MentorshipConfig) {
  return and(
    ne(zuvyMentorSlotBooking.status, 'cancelled'),
    // When the booking was made (confirmedAt; older rows may only have the
    // other two).
    sql`coalesce(${zuvyMentorSlotBooking.confirmedAt}, ${zuvyMentorSlotBooking.bookedAt}, ${zuvyMentorSlotBooking.createdAt}) >= ${config.creditsCountedFrom.toISOString()}::timestamptz`,
    notExists(
      executor
        .select({ id: zuvyMentorSessionAttendance.id })
        .from(zuvyMentorSessionAttendance)
        .where(
          and(
            eq(
              zuvyMentorSessionAttendance.mentorBookingId,
              zuvyMentorSlotBooking.id,
            ),
            eq(zuvyMentorSessionAttendance.creditRefunded, true),
          ),
        ),
    ),
  );
}

/**
 * A student's credits and gap, worked out from their bookings every time:
 *
 * - A booking uses a credit when it isn't cancelled, its credit wasn't
 *   refunded after a no-show (MentorAttendanceJob), and it was made on or
 *   after `credits_counted_from`. Credits are per student, across courses.
 * - The gap runs from the start of the latest such session, so cancelling
 *   it, a refund or a reschedule moves the gap with no extra code.
 *
 * zuvy_student_booking_metrics is only a cache of this (written by
 * MentorSlotService.recomputeStudentBookingMetrics) and the per-student lock.
 */
@Injectable()
export class CreditService {
  /**
   * Takes the student's credit lock until the transaction ends (creating the
   * student's metrics row if there is none). Every booking, cancel and
   * recount for one student takes it, so they run one after the other: two
   * bookings sent at the same moment can't both see a free credit.
   *
   * Lock order: take it after the slot row and the licence-pool lock, never
   * before them (cancelBooking takes the booking, then the slot, then the
   * pool, then this).
   */
  async lockStudent(trx: any, studentUserId: bigint, countedFrom: Date) {
    await trx
      .insert(zuvyStudentBookingMetrics)
      .values({
        userId: studentUserId,
        quotaResetDate: countedFrom,
      } as typeof zuvyStudentBookingMetrics.$inferInsert)
      .onConflictDoNothing({ target: zuvyStudentBookingMetrics.userId });
    await trx
      .select({ id: zuvyStudentBookingMetrics.id })
      .from(zuvyStudentBookingMetrics)
      .where(eq(zuvyStudentBookingMetrics.userId, studentUserId))
      .for('update');
  }

  /** How many credits the student has used, and their latest session. */
  async loadUsage(
    executor: any,
    studentUserId: bigint,
    config: MentorshipConfig,
    // Leave this booking out: "what would the credits be after cancelling it?"
    excludeBookingId?: number,
  ): Promise<CreditUsage> {
    const [row] = await executor
      .select(usageColumns)
      .from(zuvyMentorSlotBooking)
      .innerJoin(
        zuvyMentorSlotAvailability,
        eq(
          zuvyMentorSlotAvailability.id,
          zuvyMentorSlotBooking.slotAvailabilityId,
        ),
      )
      .where(
        and(
          eq(zuvyMentorSlotBooking.studentUserId, studentUserId),
          excludeBookingId !== undefined
            ? ne(zuvyMentorSlotBooking.id, excludeBookingId)
            : undefined,
          usesCredit(executor, config),
        ),
      );

    return toUsage(row);
  }

  /**
   * loadUsage for many students in one query (admin tables and exports).
   * Keyed by the student's user id as a string; a student with no booking
   * that uses a credit is in the map with 0 used.
   */
  async loadUsageForStudents(
    executor: any,
    studentUserIds: Array<bigint | number | string>,
    config: MentorshipConfig,
  ): Promise<Map<string, CreditUsage>> {
    const ids = [...new Set(studentUserIds.map((id) => String(id)))];
    const result = new Map<string, CreditUsage>(
      ids.map((id) => [id, toUsage(undefined)]),
    );
    // Keeps each statement well under Postgres's bind-parameter limit.
    for (let i = 0; i < ids.length; i += 5000) {
      const chunk = ids.slice(i, i + 5000).map((id) => BigInt(id));
      const rows = await executor
        .select({
          studentUserId: zuvyMentorSlotBooking.studentUserId,
          ...usageColumns,
        })
        .from(zuvyMentorSlotBooking)
        .innerJoin(
          zuvyMentorSlotAvailability,
          eq(
            zuvyMentorSlotAvailability.id,
            zuvyMentorSlotBooking.slotAvailabilityId,
          ),
        )
        .where(
          and(
            inArray(zuvyMentorSlotBooking.studentUserId, chunk),
            usesCredit(executor, config),
          ),
        )
        .groupBy(zuvyMentorSlotBooking.studentUserId);
      for (const row of rows) {
        result.set(String(row.studentUserId), toUsage(row));
      }
    }
    return result;
  }

  /** Credit positions for many students now (read only; takes no lock). */
  async getStates(
    studentUserIds: Array<bigint | number | string>,
    config: MentorshipConfig,
    executor: any = db,
    now = new Date(),
  ): Promise<Map<string, CreditState>> {
    const usage = await this.loadUsageForStudents(
      executor,
      studentUserIds,
      config,
    );
    const result = new Map<string, CreditState>();
    for (const [id, u] of usage) {
      result.set(id, computeCreditState(u, config, now));
    }
    return result;
  }

  /** The student's credit position now (read only; takes no lock). */
  async getState(
    studentUserId: bigint,
    config: MentorshipConfig,
    executor: any = db,
    now = new Date(),
  ): Promise<CreditState> {
    const usage = await this.loadUsage(executor, studentUserId, config);
    return computeCreditState(usage, config, now);
  }
}
