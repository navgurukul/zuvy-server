import { BadRequestException } from '@nestjs/common';

/** A whole number written in a query string ("10", "-2"); else null. */
function wholeNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isInteger(value) ? value : null;
  if (typeof value !== 'string' || !/^-?\d+$/.test(value.trim())) return null;
  return Number(value.trim());
}

/**
 * limit and offset for the session lists, read the same way as on the
 * mentors list (GET /student/mentors): whole numbers, 0 or more. Missing
 * means the default. Anything else is a 400; a negative offset used to reach
 * the database and come back as a 500.
 */
export function parseListPaging(
  limit: unknown,
  offset: unknown,
  defaults = { limit: 10, offset: 0 },
): { limit: number; offset: number } {
  const read = (value: unknown, name: string, fallback: number) => {
    if (value === undefined || value === null || value === '') return fallback;
    const n = wholeNumber(value);
    if (n === null || n < 0) {
      throw new BadRequestException(
        `${name} must be a whole number, 0 or more.`,
      );
    }
    return n;
  };
  return {
    limit: read(limit, 'limit', defaults.limit),
    offset: read(offset, 'offset', defaults.offset),
  };
}

/**
 * weekOffset for the mentor's week view: a whole number of weeks from this
 * one (negative for past weeks). Missing means this week. Anything else is a
 * 400; "abc" used to reach the database as an invalid date and come back as
 * a 500.
 */
export function parseWeekOffset(value: unknown): number {
  if (value === undefined || value === null || value === '') return 0;
  const n = wholeNumber(value);
  if (n === null) {
    throw new BadRequestException(
      'weekOffset must be a whole number of weeks (for example 0, 1 or -1).',
    );
  }
  return n;
}
