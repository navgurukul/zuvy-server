import {
  ADMIN_SESSION_STATUS_LABELS,
  adminRecordingStatus,
  mentorFeedbackParts,
  sessionStatusOf,
  statusOfFilter,
} from './session-status';

describe('admin session status', () => {
  it.each([
    [{ status: 'cancelled', lifecycleState: 'SCHEDULED' }, 'cancelled'],
    [{ status: 'confirmed', lifecycleState: 'CANCELLED' }, 'cancelled'],
    [{ status: 'confirmed', lifecycleState: 'COMPLETED' }, 'completed'],
    [{ status: 'confirmed', lifecycleState: 'MISSED' }, 'missed'],
    [
      {
        status: 'confirmed',
        lifecycleState: 'RESCHEDULE_PENDING',
        rescheduleStatus: 'pending',
      },
      'action_needed',
    ],
    // A pending flag without the lifecycle (as on the mentor page) is not
    // action needed.
    [
      {
        status: 'confirmed',
        lifecycleState: 'SCHEDULED',
        rescheduleStatus: 'pending',
      },
      'upcoming',
    ],
    [{ status: 'confirmed', lifecycleState: 'SCHEDULED' }, 'upcoming'],
    [{ status: 'confirmed', lifecycleState: 'IN_PROGRESS' }, 'upcoming'],
    // Cancelled wins over everything, completed over a stale pending request.
    [
      {
        status: 'cancelled',
        lifecycleState: 'RESCHEDULE_PENDING',
        rescheduleStatus: 'pending',
      },
      'cancelled',
    ],
  ])('%j -> %s', (row, expected) => {
    expect(sessionStatusOf(row)).toBe(expected);
  });

  it('labels match the mentor Sessions page', () => {
    expect(Object.values(ADMIN_SESSION_STATUS_LABELS)).toEqual([
      'Upcoming',
      'Action needed',
      'Completed',
      'Missed',
      'Cancelled',
    ]);
  });

  it.each([
    ['no_show', 'missed'],
    ['missed', 'missed'],
    ['action_needed', 'action_needed'],
    ['action-needed', 'action_needed'],
    ['UPCOMING', 'upcoming'],
    ['cancelled', 'cancelled'],
    ['confirmed', null],
    ['', null],
    [undefined, null],
  ])('filter %s -> %s', (value, expected) => {
    expect(statusOfFilter(value as any)).toBe(expected);
  });
});

describe('admin recording status', () => {
  const end = new Date('2026-11-20T10:00:00Z');
  const at = (minutesAfterEnd: number) =>
    new Date(end.getTime() + minutesAfterEnd * 60_000);
  const base = {
    sessionStatus: 'completed' as const,
    slotEnd: end,
    hasZoomMeeting: true,
    recording: null as { status: string | null; url: string | null } | null,
  };

  it('ready when the final upload has a link', () => {
    expect(
      adminRecordingStatus(
        { ...base, recording: { status: 'COMPLETED', url: 'https://x' } },
        at(60),
      ),
    ).toBe('ready');
  });

  it('not_applicable before the end, when cancelled, or not on Zoom', () => {
    expect(adminRecordingStatus(base, at(-5))).toBe('not_applicable');
    expect(
      adminRecordingStatus({ ...base, sessionStatus: 'cancelled' }, at(60)),
    ).toBe('not_applicable');
    expect(
      adminRecordingStatus({ ...base, hasZoomMeeting: false }, at(60)),
    ).toBe('not_applicable');
  });

  it('processing while the worker has it, or within 24 h with no row', () => {
    expect(
      adminRecordingStatus(
        { ...base, recording: { status: 'DISCOVERED', url: null } },
        at(60),
      ),
    ).toBe('processing');
    // FAILED is retried by the worker.
    expect(
      adminRecordingStatus(
        { ...base, recording: { status: 'FAILED', url: null } },
        at(60),
      ),
    ).toBe('processing');
    expect(adminRecordingStatus(base, at(23 * 60))).toBe('processing');
  });

  it('unavailable when it failed for good or never came', () => {
    expect(
      adminRecordingStatus(
        { ...base, recording: { status: 'PERMANENT_FAILED', url: null } },
        at(60),
      ),
    ).toBe('unavailable');
    expect(adminRecordingStatus(base, at(25 * 60))).toBe('unavailable');
  });

  it('a missed session with no recording is not_applicable', () => {
    expect(
      adminRecordingStatus({ ...base, sessionStatus: 'missed' }, at(60)),
    ).toBe('not_applicable');
    expect(
      adminRecordingStatus({ ...base, sessionStatus: 'missed' }, at(25 * 60)),
    ).toBe('not_applicable');
  });
});

describe('mentor feedback parts', () => {
  it('splits the mentor form', () => {
    expect(
      mentorFeedbackParts({ notes: 'Good', areasOfImprovement: 'DSA' }),
    ).toEqual({ notes: 'Good', areasToImprove: 'DSA' });
  });
  it('blank fields are null', () => {
    expect(mentorFeedbackParts({ notes: '', areasOfImprovement: ' ' })).toEqual(
      { notes: null, areasToImprove: null },
    );
    expect(mentorFeedbackParts(null)).toEqual({
      notes: null,
      areasToImprove: null,
    });
  });
});
