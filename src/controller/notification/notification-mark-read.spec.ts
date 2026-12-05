// db.update(...).set(...).where(cond).returning(...) stand-in: records the
// WHERE condition and returns the canned rows.
const calls: { where?: unknown } = {};
let rows: unknown[] = [];

jest.mock('../../db', () => ({
  db: {
    update: () => ({
      set: () => ({
        where: (cond: unknown) => {
          calls.where = cond;
          return { returning: () => Promise.resolve(rows) };
        },
      }),
    }),
  },
}));

import { NotFoundException } from '@nestjs/common';
import { and, eq } from 'drizzle-orm';
import { zuvyNotifications } from '../../../drizzle/schema';
import { NotificationService } from './notification.service';

describe('NotificationService.markAsRead', () => {
  beforeEach(() => {
    calls.where = undefined;
    rows = [];
  });

  it('only updates an alert the caller owns', async () => {
    rows = [{ id: 7 }];
    const out = await new NotificationService().markAsRead(7, 65757n);
    expect(out).toEqual({ message: 'Notification marked as read.' });
    expect(calls.where).toEqual(
      and(eq(zuvyNotifications.id, 7), eq(zuvyNotifications.userId, 65757n)),
    );
  });

  it("someone else's alert (or an unknown id) is a 404", async () => {
    rows = [];
    await expect(
      new NotificationService().markAsRead(7, 4078n),
    ).rejects.toThrow(NotFoundException);
  });
});
