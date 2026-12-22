import { Injectable, NotFoundException } from '@nestjs/common';
import { db } from '../../db';
import {
  users,
  zuvyMentorSlotBooking,
  zuvyMentorSlotAvailability,
  zuvyNotifications,
} from '../../../drizzle/schema';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { NotificationType } from './notification.types';
import {
  isAlertExpired,
  rescheduleRequestListMessage,
} from './notification-messages';

@Injectable()
export class NotificationService {
  /**
   * `executor` is the caller's transaction when the alert must commit or roll
   * back together with it (e.g. a booking); the global db otherwise.
   */
  async createNotification(
    params: {
      userId: bigint;
      type: string;
      title: string;
      message: string;
      referenceId?: number;
      referenceType?: string;
    },
    executor: any = db,
  ) {
    await executor.insert(zuvyNotifications).values({
      userId: params.userId,
      type: params.type,
      title: params.title,
      message: params.message,
      referenceId: params.referenceId,
      referenceType: params.referenceType,
      sentAt: new Date(),
    } as typeof zuvyNotifications.$inferInsert);
  }

  /**
   * Marks one of the caller's own alerts as read. Someone else's alert, or
   * one that doesn't exist, is a 404 (it used to mark any alert by id).
   */
  async markAsRead(notificationId: number, userId: bigint) {
    const updated = await db
      .update(zuvyNotifications)
      .set({ isRead: true } as Partial<typeof zuvyNotifications.$inferInsert>)
      .where(
        and(
          eq(zuvyNotifications.id, notificationId),
          eq(zuvyNotifications.userId, userId),
        ),
      )
      .returning({ id: zuvyNotifications.id });
    if (!updated.length) {
      throw new NotFoundException('Notification not found.');
    }
    return { message: 'Notification marked as read.' };
  }

  async getUserNotifications(userId: bigint, organizationId?: number) {
    const filters = [eq(zuvyNotifications.userId, userId)];

    if (organizationId !== undefined) {
      filters.push(sql`(
        ${zuvyNotifications.referenceType} IS DISTINCT FROM 'booking'
        OR ${zuvyNotifications.referenceId} IN (
          SELECT ${zuvyMentorSlotBooking.id}
          FROM ${zuvyMentorSlotBooking}
          WHERE ${zuvyMentorSlotBooking.organizationId} = ${organizationId}
        )
      )`);
    }

    const notifications = await db
      .select()
      .from(zuvyNotifications)
      .where(and(...filters))
      .orderBy(desc(zuvyNotifications.createdAt));

    const bookingReferenceIds = notifications
      .filter((item) => item.referenceType === 'booking' && item.referenceId)
      .map((item) => item.referenceId);

    let bookingMap = new Map<number, any>();
    if (bookingReferenceIds.length > 0) {
      const bookings = await db
        .select({
          bookingId: zuvyMentorSlotBooking.id,
          mentorUserId: zuvyMentorSlotBooking.mentorUserId,
          studentUserId: zuvyMentorSlotBooking.studentUserId,
          slotStart: zuvyMentorSlotAvailability.slotStartDateTime,
          slotEnd: zuvyMentorSlotAvailability.slotEndDateTime,
          status: zuvyMentorSlotBooking.status,
          lifecycleState: zuvyMentorSlotBooking.sessionLifecycleState,
          rescheduleStatus: zuvyMentorSlotBooking.rescheduleStatus,
          rescheduleRequestedAt: zuvyMentorSlotBooking.rescheduleRequestedAt,
          referenceId: zuvyMentorSlotBooking.id,
        })
        .from(zuvyMentorSlotBooking)
        .leftJoin(
          zuvyMentorSlotAvailability,
          eq(
            zuvyMentorSlotAvailability.id,
            zuvyMentorSlotBooking.slotAvailabilityId,
          ),
        )
        .where(inArray(zuvyMentorSlotBooking.id, bookingReferenceIds));

      const userIds = [
        ...new Set(
          bookings.flatMap((booking) => [
            booking.mentorUserId,
            booking.studentUserId,
          ]),
        ),
      ];

      const usersById = userIds.length
        ? await db
            .select({ id: users.id, name: users.name })
            .from(users)
            .where(inArray(users.id, userIds))
        : [];

      const userMap = new Map<bigint, string>(
        usersById.map((user) => [user.id, user.name] as [bigint, string]),
      );

      bookings.forEach((booking) => {
        bookingMap.set(booking.referenceId, {
          ...booking,
          mentorName: userMap.get(booking.mentorUserId) ?? null,
          studentName: userMap.get(booking.studentUserId) ?? null,
        });
      });
    }

    const now = new Date();
    const enrichedNotifications = notifications.map((notification) => {
      const booking =
        notification.referenceType === 'booking'
          ? bookingMap.get(notification.referenceId)
          : undefined;
      // An alert about something that is over (session started or done,
      // request answered) shows as read, so stale banners and counts go away.
      const expired = isAlertExpired(
        notification.type,
        booking,
        now,
        notification.createdAt,
      );

      const mentorName = booking?.mentorName;
      const studentName = booking?.studentName;

      const start = booking?.slotStart ? new Date(booking.slotStart) : null;

      const end = booking?.slotEnd ? new Date(booking.slotEnd) : null;

      const sessionTime =
        start && end
          ? `${start.toLocaleDateString('en-IN')} ${start.toLocaleTimeString(
              'en-IN',
              {
                hour: 'numeric',
                minute: '2-digit',
              },
            )} - ${end.toLocaleTimeString('en-IN', {
              hour: 'numeric',
              minute: '2-digit',
            })}`
          : null;

      let message = notification.message;

      switch (notification.type) {
        case NotificationType.BOOKING_CREATED:
          message =
            studentName && sessionTime
              ? `${studentName} booked a mentorship session with you on ${sessionTime}.`
              : message;
          break;

        case NotificationType.BOOKING_CONFIRMED:
          message =
            mentorName && sessionTime
              ? `Your mentorship session with ${mentorName} is confirmed for ${sessionTime}.`
              : message;
          break;

        case NotificationType.BOOKING_CANCELLED:
          message = sessionTime
            ? `Your mentorship session scheduled for ${sessionTime} has been cancelled.`
            : message;
          break;

        case NotificationType.RESCHEDULE_REQUEST:
          message = rescheduleRequestListMessage(message, studentName);
          break;

        // A stored line (the Zuvy team answered for the mentor) is kept as is.
        case NotificationType.RESCHEDULE_ACCEPTED:
          if (notification.message) break;
          message = sessionTime
            ? `Your reschedule request has been accepted. New session: ${sessionTime}.`
            : message;
          break;

        case NotificationType.RESCHEDULE_DECLINED:
          if (notification.message) break;
          message = mentorName
            ? `${mentorName} declined your reschedule request.`
            : message;
          break;

        case NotificationType.FEEDBACK_SUBMITTED:
          message = 'Feedback has been submitted for this session.';
          break;
      }

      return {
        ...notification,
        isRead: notification.isRead || expired,
        expired,
        message,
        studentName,
        mentorName,
        sessionStart: booking?.slotStart ?? null,
        sessionEnd: booking?.slotEnd ?? null,
        eventType: notification.type,
      };
    });

    return {
      // Every notification of the user is loaded above, so this is the same
      // count as before, minus the expired alerts.
      unreadCount: enrichedNotifications.filter((n) => !n.isRead).length,
      total: enrichedNotifications.length,
      data: enrichedNotifications,
    };
  }
}
