import { BadRequestException } from '@nestjs/common';
import { parseListPaging, parseWeekOffset } from './query-params';

describe('parseListPaging', () => {
  it('uses the defaults when nothing is sent', () => {
    expect(parseListPaging(undefined, undefined)).toEqual({
      limit: 10,
      offset: 0,
    });
    expect(parseListPaging('', '')).toEqual({ limit: 10, offset: 0 });
  });

  it('reads whole numbers from the query string', () => {
    expect(parseListPaging('50', '100')).toEqual({ limit: 50, offset: 100 });
    expect(parseListPaging(' 5 ', '0')).toEqual({ limit: 5, offset: 0 });
    expect(parseListPaging(0, 0)).toEqual({ limit: 0, offset: 0 });
  });

  it.each([
    ['-1', undefined, 'limit'],
    [undefined, '-1', 'offset'],
    ['abc', undefined, 'limit'],
    [undefined, 'abc', 'offset'],
    ['1.5', undefined, 'limit'],
    [undefined, '2e3', 'offset'],
    [undefined, 'NaN', 'offset'],
  ])('limit=%p offset=%p → 400 naming %s', (limit, offset, name) => {
    expect(() => parseListPaging(limit, offset)).toThrow(BadRequestException);
    expect(() => parseListPaging(limit, offset)).toThrow(
      `${name} must be a whole number, 0 or more.`,
    );
  });
});

describe('parseWeekOffset', () => {
  it('this week when nothing is sent', () => {
    expect(parseWeekOffset(undefined)).toBe(0);
    expect(parseWeekOffset('')).toBe(0);
  });

  it('reads past and future weeks', () => {
    expect(parseWeekOffset('2')).toBe(2);
    expect(parseWeekOffset('-3')).toBe(-3);
    expect(parseWeekOffset(1)).toBe(1);
  });

  it.each(['abc', '1.5', '1w', 'NaN'])('%p → 400', (value) => {
    expect(() => parseWeekOffset(value)).toThrow(BadRequestException);
    expect(() => parseWeekOffset(value)).toThrow(
      'weekOffset must be a whole number of weeks (for example 0, 1 or -1).',
    );
  });
});
