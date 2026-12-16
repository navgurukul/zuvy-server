import { Injectable } from '@nestjs/common';
import { db } from '../../../db';
import {
  zuvyMentorSlotBooking,
  zuvyMentorSlotAvailability,
} from '../../../../drizzle/schema';
import { and, eq, ne, sql, gte, lte, inArray } from 'drizzle-orm';
import {
  MENTOR_ACTIVE_STATES,
  ongoingCondition,
  upcomingCondition,
} from '../session/session-tabs';

@Injectable()
export class MentorMetricsService {
  private mentorScopeConditions(mentorUserId: bigint, organizationId?: number) {
    const conditions = [eq(zuvyMentorSlotBooking.mentorUserId, mentorUserId)];
    if (organizationId !== undefined) {
      conditions.push(eq(zuvyMentorSlotBooking.organizationId, organizationId));
    }
    return conditions;
  }

  async getMentorMetrics(
    mentorUserId: bigint,
    organizationId?: number,
    filter: 'all' | '30d' | '3m' = 'all',
  ) {
    const now = new Date();

    let fromDate: Date | null = null;

    const endOfToday = new Date();
    endOfToday.setHours(23, 59, 59, 999);

    if (filter === '30d') {
      fromDate = new Date();
      fromDate.setDate(fromDate.getDate() - 30);
    }

    if (filter === '3m') {
      fromDate = new Date();
      fromDate.setMonth(fromDate.getMonth() - 3);
    }

    /* ==========================================================
       SESSION FILTERING (ACTUAL SESSION DATE)
    ========================================================== */

    const sessionConditions: any[] = this.mentorScopeConditions(
      mentorUserId,
      organizationId,
    );

    if (fromDate) {
      // Sessions starting in the period (fromDate to the end of today).
      // A subquery, so an empty period still returns the full response
      // shape (it used to return a different one) and the period's slot ids
      // stay in the database instead of being loaded here.
      sessionConditions.push(
        inArray(
          zuvyMentorSlotBooking.slotAvailabilityId,
          db
            .select({ id: zuvyMentorSlotAvailability.id })
            .from(zuvyMentorSlotAvailability)
            .where(
              and(
                gte(zuvyMentorSlotAvailability.slotStartDateTime, fromDate),
                lte(zuvyMentorSlotAvailability.slotStartDateTime, endOfToday),
              ),
            ),
        ),
      );
    }

    /* ==========================================================
       SESSION COUNTS
    ========================================================== */

    const [sessionCounts] = await db
      .select({
        total: sql<number>`COUNT(*)`,
        completed: sql<number>`
          COUNT(*) FILTER (
            WHERE session_lifecycle_state = 'COMPLETED'
          )
        `,
        cancelled: sql<number>`
          COUNT(*) FILTER (
            WHERE session_lifecycle_state = 'CANCELLED'
          )
        `,
        missed: sql<number>`
          COUNT(*) FILTER (
            WHERE session_lifecycle_state = 'MISSED'
          )
        `,
      })
      .from(zuvyMentorSlotBooking)
      .where(and(...sessionConditions));

    const total = Number(sessionCounts.total || 0);
    const completed = Number(sessionCounts.completed || 0);
    const cancelled = Number(sessionCounts.cancelled || 0);
    const missed = Number(sessionCounts.missed || 0);

    const completionRate = total > 0 ? (completed / total) * 100 : 0;

    const cancellationRate = total > 0 ? (cancelled / total) * 100 : 0;

    /* ==========================================================
       RATINGS
    ========================================================== */

    const [ratingData] = await db
      .select({
        avgRating: sql<number>`AVG(mentor_rating)`,
        ratingCount: sql<number>`COUNT(mentor_rating)`,
      })
      .from(zuvyMentorSlotBooking)
      .where(and(...sessionConditions));

    /* ==========================================================
       UPCOMING SESSIONS
    ========================================================== */

    // Deliberately NOT reusing sessionConditions here: its optional last
    // entry (inArray on filteredSlotIds, pushed above when fromDate is set)
    // scopes to the PAST 30d/3m window for the completed/cancelled/missed
    // counts, and "upcoming" is in the future. Only the mentor/org scoping
    // applies (see MDA-12).
    //
    // The same as the Sessions tabs: upcoming = not started yet, ongoing =
    // started and not ended (happening now). With a 30d/3m period, upcoming
    // still counts only sessions starting by the end of today (unchanged);
    // ongoing is always "now".
    const upcomingSql =
      filter === 'all'
        ? upcomingCondition(now, MENTOR_ACTIVE_STATES)
        : and(
            upcomingCondition(now, MENTOR_ACTIVE_STATES),
            lte(zuvyMentorSlotAvailability.slotStartDateTime, endOfToday),
          );

    const [upcoming] = await db
      .select({
        upcomingCount: sql<number>`COUNT(*) FILTER (WHERE ${upcomingSql})`,
        ongoingCount: sql<number>`COUNT(*) FILTER (WHERE ${ongoingCondition(now, MENTOR_ACTIVE_STATES)})`,
      })
      .from(zuvyMentorSlotBooking)
      .innerJoin(
        zuvyMentorSlotAvailability,
        eq(
          zuvyMentorSlotAvailability.id,
          zuvyMentorSlotBooking.slotAvailabilityId,
        ),
      )
      .where(and(...this.mentorScopeConditions(mentorUserId, organizationId)));

    const upcomingCount = Number(upcoming?.upcomingCount || 0);
    const ongoingCount = Number(upcoming?.ongoingCount || 0);

    /* ==========================================================
       SLOT UTILIZATION
    ========================================================== */

    // A removed slot (kept only for its cancelled bookings) isn't offered
    // time, so it doesn't count towards the mentor's slots.
    const utilizationConditions: any[] = [
      ne(zuvyMentorSlotAvailability.status, 'removed'),
    ];

    if (fromDate) {
      utilizationConditions.push(
        gte(zuvyMentorSlotAvailability.slotStartDateTime, fromDate),
      );
    }

    const [slotUtilization] = await db
      .select({
        totalSlots: sql<number>`COUNT(*)`,
        usedSlots: sql<number>`
          COUNT(*) FILTER (
            WHERE current_booked_count > 0
          )
        `,
      })
      .from(zuvyMentorSlotAvailability)
      .where(
        and(
          ...utilizationConditions,
          organizationId !== undefined
            ? sql`${zuvyMentorSlotAvailability.mentorSlotManagementId} IN (
                SELECT id
                FROM zuvy_mentor_slot_management
                WHERE mentor_user_id = ${mentorUserId}
                  AND organization_id = ${organizationId}
              )`
            : sql`${zuvyMentorSlotAvailability.mentorSlotManagementId} IN (
                SELECT id
                FROM zuvy_mentor_slot_management
                WHERE mentor_user_id = ${mentorUserId}
              )`,
        ),
      );

    const totalSlots = Number(slotUtilization.totalSlots || 0);

    const usedSlots = Number(slotUtilization.usedSlots || 0);

    const utilizationRate = totalSlots > 0 ? (usedSlots / totalSlots) * 100 : 0;

    return {
      filter,
      sessions: {
        total,
        completed,
        cancelled,
        missed,
        upcoming: upcomingCount,
        ongoing: ongoingCount,
        completionRate: completionRate.toFixed(2),
        cancellationRate: cancellationRate.toFixed(2),
      },
      ratings: {
        averageRating: Number(ratingData.avgRating || 0).toFixed(2),
        totalRatings: Number(ratingData.ratingCount || 0),
      },
      utilization: {
        totalSlots,
        usedSlots,
        utilizationRate: utilizationRate.toFixed(2),
      },
    };
  }
}
