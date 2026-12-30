import {
  clipToSessionWindow,
  sessionPresenceWindow,
  summarizeBookingAttendance,
} from './mentor-session-attendance';

// Session 2:00 PM – 3:00 PM; counted presence 1:50 PM – 3:15 PM
const START = new Date('2026-11-11T14:00:00Z');
const END = new Date('2026-11-11T15:00:00Z');
const t = (iso: string) => new Date(`2026-11-${iso}Z`);
const WINDOW = sessionPresenceWindow(START, END);

describe('presence window (opening the Zoom link early is not attendance)', () => {
  it('runs from 10 min before the start to 15 min after the end', () => {
    expect(WINDOW.from).toEqual(t('11T13:50:00'));
    expect(WINDOW.to).toEqual(t('11T15:15:00'));
  });

  it('drops presence that ended before the window or began after it', () => {
    const out = clipToSessionWindow(
      [
        { joinedAt: t('09T14:00:00'), leftAt: t('09T14:05:00') }, // 2 days early
        { joinedAt: t('11T15:20:00'), leftAt: t('11T15:30:00') }, // after
        { joinedAt: null, leftAt: t('11T13:00:00') }, // orphan leave, early
      ],
      WINDOW,
    );
    expect(out).toEqual([]);
  });

  it('an early join that stays counts from the window start; in-window rows are unchanged', () => {
    const inWindow = { joinedAt: t('11T14:02:00'), leftAt: t('11T14:40:00') };
    const out = clipToSessionWindow(
      [{ joinedAt: t('11T13:00:00'), leftAt: null }, inWindow],
      WINDOW,
    );
    expect(out[0].joinedAt).toEqual(WINDOW.from);
    expect(out[0].leftAt).toBeNull();
    expect(out[1]).toBe(inWindow);
  });
});

describe('summarizeBookingAttendance with the session window', () => {
  const ctx = {
    hasZoomMeeting: true,
    isCancelled: false,
    now: t('11T14:30:00'),
    scheduledStart: START,
    scheduledEnd: END,
  };

  it('an early test run that ended does not end the session or mark anyone absent', () => {
    const out = summarizeBookingAttendance(
      [
        {
          participantRole: 'STUDENT',
          joinedAt: t('10T10:00:00'),
          leftAt: t('10T10:02:00'),
        },
      ],
      { ...ctx, meetingEndedAt: t('10T10:02:30') },
    );
    expect(out.studentAttendance.status).toBe('PENDING');
    expect(out.mentorAttendance.status).toBe('PENDING');
  });

  it('counts minutes only from the window start for an early joiner', () => {
    const out = summarizeBookingAttendance(
      [
        {
          participantRole: 'STUDENT',
          joinedAt: t('11T13:00:00'),
          leftAt: t('11T14:20:00'),
        },
      ],
      { ...ctx, meetingEndedAt: null },
    );
    expect(out.studentAttendance.status).toBe('ATTENDED');
    expect(out.studentAttendance.joinedAt).toEqual(WINDOW.from);
    expect(out.studentAttendance.durationAttended).toBe(30);
  });
});
