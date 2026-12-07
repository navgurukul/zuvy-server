import {
  isAlertExpired,
  rescheduleRequestListMessage,
} from './notification-messages';

describe('reschedule request line in the notification list', () => {
  const stored =
    'A student asked to move their session to 11 Nov 2026, 5:00 pm. Reply by 6 Nov 2026, 6:00 pm, or the session stays as booked.';

  it("keeps the new time and reply-by deadline, with the student's name", () => {
    expect(rescheduleRequestListMessage(stored, 'Riya Sharma')).toBe(
      'Riya Sharma asked to move their session to 11 Nov 2026, 5:00 pm. Reply by 6 Nov 2026, 6:00 pm, or the session stays as booked.',
    );
  });

  it('keeps the stored line as is when the name is unknown', () => {
    expect(rescheduleRequestListMessage(stored, null)).toBe(stored);
    expect(rescheduleRequestListMessage(stored, undefined)).toBe(stored);
  });

  it('older requests (stored empty) keep the generic line', () => {
    expect(rescheduleRequestListMessage('', 'Riya Sharma')).toBe(
      'Riya Sharma requested to reschedule this mentorship session.',
    );
    expect(rescheduleRequestListMessage('', null)).toBe('');
  });
});

describe('alerts about something that is over', () => {
  const now = new Date('2026-12-01T10:00:00Z');
  const booking = (
    over: Partial<Parameters<typeof isAlertExpired>[1]> = {},
  ) => ({
    status: 'confirmed',
    lifecycleState: 'SCHEDULED',
    rescheduleStatus: null,
    slotStart: new Date('2026-12-02T10:00:00Z'),
    ...over,
  });

  it('upcoming-session alert stays while the session is ahead', () => {
    expect(isAlertExpired('BOOKING_CREATED', booking(), now)).toBe(false);
  });

  it.each([
    ['completed', { lifecycleState: 'COMPLETED' }],
    ['missed', { lifecycleState: 'MISSED' }],
    ['in progress', { lifecycleState: 'IN_PROGRESS' }],
    ['cancelled', { status: 'cancelled' }],
    ['already started', { slotStart: new Date('2026-12-01T09:59:00Z') }],
  ])('upcoming-session alert expires once %s', (_label, over) => {
    expect(isAlertExpired('BOOKING_CREATED', booking(over as any), now)).toBe(
      true,
    );
    expect(
      isAlertExpired('SESSION_REMINDER_1H', booking(over as any), now),
    ).toBe(true);
  });

  it('reschedule request expires once answered, expired or cancelled', () => {
    const pending = booking({
      lifecycleState: 'RESCHEDULE_PENDING',
      rescheduleStatus: 'pending',
    });
    expect(isAlertExpired('RESCHEDULE_REQUEST', pending, now)).toBe(false);
    for (const rescheduleStatus of ['accepted', 'declined', 'expired', null]) {
      expect(
        isAlertExpired(
          'RESCHEDULE_REQUEST',
          booking({ rescheduleStatus }),
          now,
        ),
      ).toBe(true);
    }
    expect(
      isAlertExpired(
        'RESCHEDULE_REQUEST',
        { ...pending, status: 'cancelled' },
        now,
      ),
    ).toBe(true);
  });

  it("an earlier request's alert stays read when a new request is pending", () => {
    const pending = booking({
      lifecycleState: 'RESCHEDULE_PENDING',
      rescheduleStatus: 'pending',
      rescheduleRequestedAt: new Date('2026-12-01T09:00:00Z'),
    } as any);
    // The first request's alert, two days before the current request
    expect(
      isAlertExpired(
        'RESCHEDULE_REQUEST',
        pending,
        now,
        new Date('2026-11-29T09:00:00Z'),
      ),
    ).toBe(true);
    // The current request's own alert
    expect(
      isAlertExpired(
        'RESCHEDULE_REQUEST',
        pending,
        now,
        new Date('2026-12-01T09:00:00.300Z'),
      ),
    ).toBe(false);
  });

  it('news alerts never expire, and a missing booking leaves it alone', () => {
    const done = booking({ lifecycleState: 'COMPLETED' });
    for (const type of [
      'BOOKING_CONFIRMED',
      'BOOKING_CANCELLED',
      'RESCHEDULE_ACCEPTED',
      'RESCHEDULE_DECLINED',
      'FEEDBACK_SUBMITTED',
    ]) {
      expect(isAlertExpired(type, done, now)).toBe(false);
    }
    expect(isAlertExpired('BOOKING_CREATED', null, now)).toBe(false);
  });
});
