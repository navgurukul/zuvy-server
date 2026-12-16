// A chainable stand-in for db.select(): every query records its selected
// fields, WHERE condition and joins, and resolves (when awaited) to the next
// canned result in call order. A query that is never awaited, like the
// period subquery passed to inArray, takes no result.
type FakeQuery = {
  fields?: Record<string, unknown>;
  condition?: unknown;
  joins: unknown[][];
  awaited: boolean;
};
const queries: FakeQuery[] = [];
const resultQueue: unknown[] = [];

jest.mock('../../../db', () => ({
  db: {
    select: (fields?: Record<string, unknown>) => {
      const record: FakeQuery = { fields, joins: [], awaited: false };
      queries.push(record);
      const q: any = {
        from: () => q,
        innerJoin: (...args: unknown[]) => {
          record.joins.push(args);
          return q;
        },
        where: (condition: unknown) => {
          record.condition = condition;
          return q;
        },
        then: (resolve: any, reject: any) => {
          record.awaited = true;
          return Promise.resolve(resultQueue.shift()).then(resolve, reject);
        },
      };
      return q;
    },
  },
}));

import { and, eq, SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { zuvyMentorSlotBooking } from '../../../../drizzle/schema';
import { MentorMetricsService } from './mentor-metrics.service';

// Only Date is faked, so awaiting still works.
const NOW = new Date('2026-11-27T06:30:00.000Z');
beforeAll(() => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: [
      'nextTick',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
      'hrtime',
      'performance',
    ],
  });
});
afterAll(() => jest.useRealTimers());

const dialect = new PgDialect();
const render = (s: unknown) => dialect.sqlToQuery(s as SQL);

/** The awaited queries in order: counts, ratings, upcoming, utilization. */
const awaited = () => queries.filter((q) => q.awaited);
const upcomingQuery = () => queries.find((q) => q.joins.length > 0);

const counts = (n = 0) => [{ total: n, completed: 0, cancelled: 0, missed: 0 }];
const ratings = [{ avgRating: null, ratingCount: 0 }];
const utilization = [{ totalSlots: 0, usedSlots: 0 }];

describe('MentorMetricsService.getMentorMetrics — upcoming and ongoing', () => {
  beforeEach(() => {
    queries.length = 0;
    resultQueue.length = 0;
  });

  it('upcoming = not started, ongoing = happening now; scoped to the mentor and org', async () => {
    const mentorUserId = 41027n;
    const organizationId = 9;
    resultQueue.push(
      counts(2),
      ratings,
      [{ upcomingCount: 3, ongoingCount: 1 }],
      utilization,
    );

    const result: any = await new MentorMetricsService().getMentorMetrics(
      mentorUserId,
      organizationId,
      'all',
    );

    expect(result.sessions.upcoming).toBe(3);
    expect(result.sessions.ongoing).toBe(1);
    expect(awaited()).toHaveLength(4);
    const q = upcomingQuery();
    expect(q?.joins).toHaveLength(1);
    // Only the mentor/org scoping in WHERE (MDA-12): the tab rules are in the counts.
    expect(q?.condition).toEqual(
      and(
        eq(zuvyMentorSlotBooking.mentorUserId, mentorUserId),
        eq(zuvyMentorSlotBooking.organizationId, organizationId),
      ),
    );
    const up = render(q?.fields?.upcomingCount);
    expect(up.sql).toContain('"zuvy_mentor_slot_booking"."status" <> $');
    expect(up.sql).toContain(
      '"zuvy_mentor_slot_availability"."slot_start_date_time" > $',
    );
    expect(up.sql).not.toContain('slot_end_date_time');
    expect(up.params).toEqual(
      expect.arrayContaining(['SCHEDULED', 'IN_PROGRESS']),
    );
    expect(up.params).not.toContain('RESCHEDULE_PENDING');
    const on = render(q?.fields?.ongoingCount);
    expect(on.sql).toContain(
      '"zuvy_mentor_slot_availability"."slot_start_date_time" <= $',
    );
    expect(on.sql).toContain(
      '"zuvy_mentor_slot_availability"."slot_end_date_time" > $',
    );
  });

  it('with a period (30d), upcoming is also bounded to the end of today; ongoing is not', async () => {
    resultQueue.push(
      counts(2),
      ratings,
      [{ upcomingCount: 5, ongoingCount: 0 }],
      utilization,
    );

    const result: any = await new MentorMetricsService().getMentorMetrics(
      41027n,
      9,
      '30d',
    );

    expect(result.sessions.upcoming).toBe(5);
    expect(result.sessions.ongoing).toBe(0);
    const q = upcomingQuery();
    const up = render(q?.fields?.upcomingCount);
    const endOfToday = new Date(NOW);
    endOfToday.setHours(23, 59, 59, 999);
    expect(up.sql).toContain(
      '"zuvy_mentor_slot_availability"."slot_start_date_time" <= $',
    );
    expect(up.params).toContainEqual(endOfToday.toISOString());
    const on = render(q?.fields?.ongoingCount);
    expect(on.params).not.toContainEqual(endOfToday.toISOString());
  });

  it('keeps the same scoping when no organizationId is given', async () => {
    const mentorUserId = 41027n;
    resultQueue.push(
      counts(),
      ratings,
      [{ upcomingCount: 1, ongoingCount: 0 }],
      utilization,
    );

    const result = await new MentorMetricsService().getMentorMetrics(
      mentorUserId,
      undefined,
      '3m',
    );

    expect(result.sessions.upcoming).toBe(1);
    expect(upcomingQuery()?.condition).toEqual(
      and(eq(zuvyMentorSlotBooking.mentorUserId, mentorUserId)),
    );
  });

  it('returns the full response shape for a period with no sessions (no early return)', async () => {
    resultQueue.push(
      counts(),
      ratings,
      [{ upcomingCount: 0, ongoingCount: 0 }],
      utilization,
    );

    const result: any = await new MentorMetricsService().getMentorMetrics(
      41027n,
      9,
      '30d',
    );

    expect(result.filter).toBe('30d');
    expect(result.sessions).toEqual({
      total: 0,
      completed: 0,
      cancelled: 0,
      missed: 0,
      upcoming: 0,
      ongoing: 0,
      completionRate: '0.00',
      cancellationRate: '0.00',
    });
    expect(result.upcomingSessions).toBeUndefined();
    // The period's slots are a subquery: built, never loaded on their own.
    expect(queries.filter((q) => !q.awaited)).toHaveLength(1);
    expect(awaited()).toHaveLength(4);
  });
});
