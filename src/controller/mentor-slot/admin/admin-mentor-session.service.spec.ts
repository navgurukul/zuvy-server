// Each db.select(...) chain resolves (at .limit()) to the next queued result.
const selectResults: any[][] = [];
const chain: any = new Proxy(
  {},
  {
    get: (_t, prop) =>
      prop === 'limit'
        ? () => Promise.resolve(selectResults.shift() ?? [])
        : () => chain,
  },
);
jest.mock('../../../db', () => ({ db: { select: () => chain } }));
jest.mock('../mentor-slot.service', () => ({ MentorSlotService: class {} }));
jest.mock('src/notification/email/email.service', () => ({
  NotificationEmailService: class {},
}));
jest.mock('src/services/zoom/zoom.service', () => ({ ZoomService: class {} }));

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { AdminMentorSessionService } from './admin-mentor-session.service';

// Session 2:00 PM – 3:00 PM
const START = new Date('2026-11-11T14:00:00Z');
const END = new Date('2026-11-11T15:00:00Z');
const at = (hhmm: string) => new Date(`2026-11-11T${hhmm}:00Z`);
const MENTOR_JOINED = new Date('2026-11-11T13:58:00Z');
const STUDENT_JOINED = new Date('2026-11-11T14:01:00Z');

const row = (mentorJoinedAt: Date | null, studentJoinedAt: Date | null) => ({
  bookingId: 1,
  slotStart: START,
  slotEnd: END,
  mentorId: 10n,
  studentId: 20n,
  mentorJoinedAt,
  studentJoinedAt,
});

describe('AdminMentorSessionService', () => {
  const service = new AdminMentorSessionService(
    {} as any,
    {} as any,
    {} as any,
  );

  describe('needsAttention at 2:05 PM', () => {
    it.each([
      ['both joined', MENTOR_JOINED, STUDENT_JOINED, false, []],
      ['mentor missing', null, STUDENT_JOINED, true, ['mentor']],
      ['student missing', MENTOR_JOINED, null, true, ['student']],
      [
        'both missing (still counts once)',
        null,
        null,
        true,
        ['mentor', 'student'],
      ],
    ])('%s', (_label, m, s, expected, notJoined) => {
      const out = service.toLiveSession(row(m, s), at('14:05'));
      expect(out.needsAttention).toBe(expected);
      expect(out.notJoined).toEqual(notJoined);
    });
  });

  it('does not flag a session only 3 minutes in', () => {
    const out = service.toLiveSession(row(null, null), at('14:03'));
    expect(out.phase).toBe('in_progress');
    expect(out.needsAttention).toBe(false);
  });

  it('does not flag before start or after end', () => {
    expect(service.toLiveSession(row(null, null), at('13:50')).phase).toBe(
      'starting_soon',
    );
    expect(
      service.toLiveSession(row(null, null), at('13:50')).needsAttention,
    ).toBe(false);
    expect(service.toLiveSession(row(null, null), at('15:10')).phase).toBe(
      'ended',
    );
    expect(
      service.toLiveSession(row(null, null), at('15:10')).needsAttention,
    ).toBe(false);
  });

  describe('joinStatus', () => {
    it.each([
      ['before start', '13:55', null, null, 'starting_soon', null],
      ['3 min in, nobody yet (waiting)', '14:03', null, null, 'waiting', 3],
      [
        '3 min in, student waiting',
        '14:03',
        null,
        STUDENT_JOINED,
        'waiting',
        3,
      ],
      [
        '5 min in, mentor missing',
        '14:05',
        null,
        STUDENT_JOINED,
        'mentor_not_joined',
        5,
      ],
      [
        '5 min in, student missing',
        '14:05',
        MENTOR_JOINED,
        null,
        'student_not_joined',
        5,
      ],
      ['5 min in, nobody joined', '14:05', null, null, 'no_one_joined', 5],
      [
        'both joined',
        '14:20',
        MENTOR_JOINED,
        STUDENT_JOINED,
        'in_progress',
        20,
      ],
      ['after end, in the 15-min tail', '15:10', null, null, 'ended', 70],
    ])('%s', (_label, hhmm, m, s, status, minutes) => {
      const out = service.toLiveSession(row(m, s), at(hhmm));
      expect(out.joinStatus).toBe(status);
      expect(out.minutesSinceStart).toBe(minutes);
      // Only the three late statuses count as needing attention.
      expect(out.needsAttention).toBe(
        ['mentor_not_joined', 'student_not_joined', 'no_one_joined'].includes(
          status,
        ),
      );
    });

    it('never returns the host (start) link', () => {
      const out: any = service.toLiveSession(
        { ...row(null, null), meetingLink: 'join', zoomStartUrl: 'host' },
        at('14:05'),
      );
      expect(out.meetingLink).toBe('join');
      expect(out.hostMeetingLink).toBeUndefined();
      expect(JSON.stringify(out)).not.toContain('host');
    });
  });

  describe('who is in the meeting now (Zoom join/leave intervals)', () => {
    const iv = (
      role: 'MENTOR' | 'STUDENT' | 'UNMATCHED',
      joined: string | null,
      left: string | null = null,
    ) => ({
      participantRole: role,
      joinedAt: joined ? at(joined) : null,
      leftAt: left ? at(left) : null,
    });
    const live = (
      m: Date | null,
      s: Date | null,
      intervals: any[],
      hhmm = '14:20',
    ) => service.toLiveSession({ ...row(m, s), intervals }, at(hhmm));

    it('nobody joined: neither person is joined or in the meeting', () => {
      for (const hhmm of ['13:55', '14:02', '14:20']) {
        const out: any = live(null, null, [], hhmm);
        expect(out.mentor).toMatchObject({
          joined: false,
          inMeeting: false,
          joinedAt: null,
        });
        expect(out.student).toMatchObject({
          joined: false,
          inMeeting: false,
          joinedAt: null,
        });
        expect(out.joinStatus).not.toBe('in_progress');
      }
    });

    it('opening the link two days early and leaving is not joining (presence window)', () => {
      const twoDaysEarly = new Date('2026-11-09T14:00:00Z');
      const out: any = service.toLiveSession(
        {
          ...row(null, twoDaysEarly),
          intervals: [
            {
              participantRole: 'STUDENT',
              joinedAt: twoDaysEarly,
              leftAt: new Date('2026-11-09T14:03:00Z'),
            },
          ],
        },
        at('14:20'),
      );
      expect(out.student).toMatchObject({ joined: false, inMeeting: false });
      expect(out.joinStatus).toBe('no_one_joined');
    });

    it('joining 30 min early and staying counts from the window start (13:50)', () => {
      const out: any = live(null, null, [
        { participantRole: 'STUDENT', joinedAt: at('13:30'), leftAt: null },
        iv('MENTOR', '13:58'),
      ]);
      expect(out.student.joined).toBe(true);
      expect(out.student.inMeeting).toBe(true);
      expect(out.student.joinedAt).toBe(at('13:50').toISOString());
      expect(out.joinStatus).toBe('in_progress');
    });

    it('both in the meeting: in_progress', () => {
      const out: any = live(MENTOR_JOINED, STUDENT_JOINED, [
        iv('MENTOR', '13:58'),
        iv('STUDENT', '14:01'),
      ]);
      expect(out.joinStatus).toBe('in_progress');
      expect(out.mentor.inMeeting).toBe(true);
      expect(out.student.inMeeting).toBe(true);
    });

    it('mentor joined then left: mentor_left with the leave time', () => {
      const out: any = live(MENTOR_JOINED, STUDENT_JOINED, [
        iv('MENTOR', '13:58', '14:10'),
        iv('STUDENT', '14:01'),
      ]);
      expect(out.joinStatus).toBe('mentor_left');
      expect(out.mentor).toMatchObject({
        joined: true,
        inMeeting: false,
        joinedAt: MENTOR_JOINED.toISOString(),
        leftAt: at('14:10').toISOString(),
      });
      // Left is not "never joined": no attention flag for it.
      expect(out.notJoined).toEqual([]);
    });

    it('student left, and both left', () => {
      expect(
        live(MENTOR_JOINED, STUDENT_JOINED, [
          iv('MENTOR', '13:58'),
          iv('STUDENT', '14:01', '14:12'),
        ]).joinStatus,
      ).toBe('student_left');
      expect(
        live(MENTOR_JOINED, STUDENT_JOINED, [
          iv('MENTOR', '13:58', '14:15'),
          iv('STUDENT', '14:01', '14:12'),
        ]).joinStatus,
      ).toBe('both_left');
    });

    it('mentor left and student never joined (5+ min in): student_not_joined, on the attention list', () => {
      const out: any = live(MENTOR_JOINED, null, [
        iv('MENTOR', '13:58', '14:03'),
      ]);
      expect(out.joinStatus).toBe('student_not_joined');
      expect(out.needsAttention).toBe(true);
      expect(out.notJoined).toEqual(['student']);
      // The per-person fields still say the mentor left.
      expect(out.mentor).toMatchObject({ joined: true, inMeeting: false });
    });

    it('mentor left in the first 5 minutes, student not in yet: mentor_left (not on the list yet)', () => {
      const out: any = live(
        MENTOR_JOINED,
        null,
        [iv('MENTOR', '13:58', '14:01')],
        '14:03',
      );
      expect(out.joinStatus).toBe('mentor_left');
      expect(out.needsAttention).toBe(false);
    });

    it('anything on the attention list reads as a *_not_joined status', () => {
      const notJoinedStatuses = [
        'mentor_not_joined',
        'student_not_joined',
        'no_one_joined',
      ];
      const states: Array<[Date | null, any[]]> = [
        [null, []],
        [MENTOR_JOINED, [iv('MENTOR', '13:58')]],
        [MENTOR_JOINED, [iv('MENTOR', '13:58', '14:03')]],
      ];
      for (const [m, mi] of states) {
        for (const [s, si] of states) {
          for (const hhmm of ['14:02', '14:10', '14:50']) {
            const studentIntervals = si.map((i: any) => ({
              ...i,
              participantRole: 'STUDENT',
            }));
            const out: any = live(m, s, [...mi, ...studentIntervals], hhmm);
            if (out.needsAttention) {
              expect(notJoinedStatuses).toContain(out.joinStatus);
            } else {
              expect(notJoinedStatuses).not.toContain(out.joinStatus);
            }
          }
        }
      }
    });

    it('rejoined after leaving: in the meeting again', () => {
      const out: any = live(MENTOR_JOINED, STUDENT_JOINED, [
        iv('MENTOR', '13:58', '14:05'),
        iv('MENTOR', '14:07'),
        iv('STUDENT', '14:01'),
      ]);
      expect(out.joinStatus).toBe('in_progress');
      expect(out.mentor.leftAt).toBeNull();
    });

    it('an admin or guest in the meeting counts as nobody', () => {
      const out: any = live(null, null, [iv('UNMATCHED', '14:01')]);
      expect(out.mentor.joined).toBe(false);
      expect(out.student.joined).toBe(false);
      expect(out.joinStatus).toBe('no_one_joined');
    });

    it('first-join time only (no intervals yet): treated as in the meeting', () => {
      const out: any = live(MENTOR_JOINED, STUDENT_JOINED, []);
      expect(out.joinStatus).toBe('in_progress');
      expect(out.mentor.inMeeting).toBe(true);
    });
  });

  describe('getAdminJoinLink', () => {
    const MIN = 60 * 1000;
    const orgAdmin = { id: 7, roles: ['admin'], orgId: 1 };
    const booking = (startIn: number, extra: any = {}) => ({
      organizationId: 1,
      bootcampId: 5,
      status: 'confirmed',
      lifecycleState: 'IN_PROGRESS',
      meetingLink: 'https://zoom.example/j/123',
      zoomMeetingId: '123',
      slotStart: new Date(Date.now() + startIn),
      slotEnd: new Date(Date.now() + startIn + 30 * MIN),
      ...extra,
    });
    // booking, course-in-org, mentorship-enabled, admin user
    const queue = (b: any) => {
      selectResults.length = 0;
      selectResults.push(
        [b],
        [{ id: 5 }],
        [{ id: 1 }],
        [{ name: 'Asha Ops', email: 'asha@zuvy.org' }],
      );
    };
    let addMeetingRegistrant: jest.Mock;
    let isLicensedUser: jest.Mock;
    let addAlternativeHost: jest.Mock;
    let getUserZak: jest.Mock;
    let reaffirmMentorMeetingAccessSettings: jest.Mock;
    let svc: AdminMentorSessionService;
    beforeEach(() => {
      reaffirmMentorMeetingAccessSettings = jest.fn().mockResolvedValue({
        success: true,
        data: { joinUrl: 'https://zoom.example/j/123?pwd=open' },
      });
      addMeetingRegistrant = jest.fn().mockResolvedValue({
        success: true,
        data: { joinUrl: 'https://zoom.example/w/123?tk=asha' },
      });
      // Default: no licensed Zoom seat (most admins)
      isLicensedUser = jest.fn().mockResolvedValue(false);
      addAlternativeHost = jest.fn().mockResolvedValue({
        success: true,
        data: { joinUrl: 'https://zoom.example/j/123?pwd=x' },
      });
      getUserZak = jest
        .fn()
        .mockResolvedValue({ success: false, error: 'no scope' });
      svc = new AdminMentorSessionService(
        {} as any,
        {} as any,
        {
          addMeetingRegistrant,
          reaffirmMentorMeetingAccessSettings,
          isLicensedUser,
          addAlternativeHost,
          getUserZak,
        } as any,
      );
    });

    describe('admin with a licensed Zoom seat: co-host', () => {
      beforeEach(() => isLicensedUser.mockResolvedValue(true));

      it('is made an alternative host and gets the join link (sign in to Zoom)', async () => {
        queue(booking(-5 * MIN));
        const out: any = await svc.getAdminJoinLink(orgAdmin, 1);
        expect(addAlternativeHost).toHaveBeenCalledWith('123', 'asha@zuvy.org');
        expect(out).toMatchObject({
          joinAs: 'cohost',
          url: 'https://zoom.example/j/123?pwd=x',
          registered: true,
          signInRequired: true,
        });
        expect(out.message).toMatch(/Sign in to Zoom as asha@zuvy.org/);
        expect(addMeetingRegistrant).not.toHaveBeenCalled();
      });

      it('with a ZAK: a start link in their own name, no sign-in needed', async () => {
        getUserZak.mockResolvedValue({ success: true, token: 'zak-asha' });
        queue(booking(-5 * MIN));
        const out: any = await svc.getAdminJoinLink(orgAdmin, 1);
        expect(out).toMatchObject({
          joinAs: 'cohost',
          url: 'https://zoom.us/s/123?zak=zak-asha',
          signInRequired: false,
        });
      });

      it('can join before the mentor has started (10 min before start)', async () => {
        queue(booking(9 * MIN));
        await expect(svc.getAdminJoinLink(orgAdmin, 1)).resolves.toMatchObject({
          joinAs: 'cohost',
        });
      });

      it("falls back to the admin's registered link when Zoom refuses the co-host", async () => {
        addAlternativeHost.mockResolvedValue({ success: false, error: 'x' });
        queue(booking(-5 * MIN));
        const out: any = await svc.getAdminJoinLink(orgAdmin, 1);
        expect(out.joinAs).toBe('registrant');
        expect(out.url).toBe('https://zoom.example/w/123?tk=asha');
      });
    });

    it('no licensed seat (any admin, any email): opens the meeting, registers them, returns their own link', async () => {
      queue(booking(-5 * MIN));
      const out: any = await svc.getAdminJoinLink(orgAdmin, 1);
      expect(addAlternativeHost).not.toHaveBeenCalled();
      expect(reaffirmMentorMeetingAccessSettings).toHaveBeenCalledWith('123');
      expect(addMeetingRegistrant).toHaveBeenCalledWith('123', {
        email: 'asha@zuvy.org',
        firstName: 'Asha Ops',
        lastName: '(Zuvy admin)',
      });
      expect(out).toMatchObject({
        joinAs: 'registrant',
        url: 'https://zoom.example/w/123?tk=asha',
        registered: true,
        signInRequired: false,
      });
      expect(out.message).toMatch(/Asha Ops \(Zuvy admin\)/);
      expect(out.message).toMatch(/even if the mentor hasn't started/);
      expect(out.url).not.toMatch(/zak=|zoom[.]us[/]s[/]/);
      expect(JSON.stringify(out)).not.toMatch(/zak/i);
    });

    it("Zoom won't register the admin: the open meeting link (asks for name)", async () => {
      addMeetingRegistrant.mockResolvedValue({ success: false, error: 'x' });
      queue(booking(-5 * MIN));
      const out: any = await svc.getAdminJoinLink(orgAdmin, 1);
      expect(out).toMatchObject({
        joinAs: 'participant',
        url: 'https://zoom.example/j/123?pwd=open',
        registered: false,
      });
      expect(out.message).toMatch(/ask for your name and email/);
    });

    it("Zoom won't open the meeting but registers the admin: their own link, may wait", async () => {
      reaffirmMentorMeetingAccessSettings.mockResolvedValue({
        success: false,
        error: 'x',
      });
      queue(booking(-5 * MIN));
      const out: any = await svc.getAdminJoinLink(orgAdmin, 1);
      expect(out.joinAs).toBe('registrant');
      expect(out.message).toMatch(/may have to wait/);
    });

    it('opens 10 min before start', async () => {
      queue(booking(9 * MIN));
      await expect(svc.getAdminJoinLink(orgAdmin, 1)).resolves.toMatchObject({
        registered: true,
      });
      queue(booking(11 * MIN));
      await expect(svc.getAdminJoinLink(orgAdmin, 1)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('closes 15 min after the end', async () => {
      queue(booking(-44 * MIN)); // ended 14 min ago
      await expect(svc.getAdminJoinLink(orgAdmin, 1)).resolves.toBeTruthy();
      queue(booking(-46 * MIN)); // ended 16 min ago
      await expect(svc.getAdminJoinLink(orgAdmin, 1)).rejects.toThrow(
        'This session has ended.',
      );
    });

    it('refuses a cancelled session', async () => {
      queue(booking(-5 * MIN, { status: 'cancelled' }));
      await expect(svc.getAdminJoinLink(orgAdmin, 1)).rejects.toThrow(
        'This session was cancelled.',
      );
    });

    it('falls back to the plain saved link when Zoom can neither open nor register', async () => {
      reaffirmMentorMeetingAccessSettings.mockResolvedValue({
        success: false,
        error: 'x',
      });
      addMeetingRegistrant.mockResolvedValue({ success: false, error: 'x' });
      queue(booking(-5 * MIN));
      const out = await svc.getAdminJoinLink(orgAdmin, 1);
      expect(out.url).toBe('https://zoom.example/j/123');
      expect(out.registered).toBe(false);
      expect((out as any).joinAs).toBe('participant');
    });

    it('403s for another org and for non-admins', async () => {
      queue(booking(-5 * MIN, { organizationId: 2 }));
      await expect(svc.getAdminJoinLink(orgAdmin, 1)).rejects.toThrow(
        ForbiddenException,
      );
      await expect(
        svc.getAdminJoinLink({ id: 3, roles: ['instructor'], orgId: 1 }, 1),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('assertCanViewCourse (course Live now)', () => {
    // course-in-org lookup, mentorship-enabled lookup, then (Ops only) the
    // course's View Mentorship setting
    const queue = (viewMentorship: boolean | null) => {
      selectResults.length = 0;
      selectResults.push([{ id: 5 }], [{ id: 1 }]);
      if (viewMentorship !== null) selectResults.push([{ viewMentorship }]);
    };

    it('lets an org admin in without checking the setting', async () => {
      queue(null);
      await expect(
        service.assertCanViewCourse(
          { id: 1, roles: ['admin'], orgId: 1 },
          1,
          5,
        ),
      ).resolves.toBeUndefined();
    });

    it("lets Ops in when the course's View Mentorship setting is on", async () => {
      queue(true);
      await expect(
        service.assertCanViewCourse({ id: 2, roles: ['ops'], orgId: 1 }, 1, 5),
      ).resolves.toBeUndefined();
    });

    it('gives Ops 403 when the setting is off', async () => {
      queue(false);
      await expect(
        service.assertCanViewCourse({ id: 2, roles: ['ops'], orgId: 1 }, 1, 5),
      ).rejects.toThrow(ForbiddenException);
    });

    it("gives Ops 403 for another organisation's course", async () => {
      queue(true);
      await expect(
        service.assertCanViewCourse({ id: 2, roles: ['ops'], orgId: 1 }, 2, 5),
      ).rejects.toThrow(ForbiddenException);
    });

    it('gives every other role 403, even with the setting on', async () => {
      for (const role of ['instructor', 'student', 'volunteer']) {
        queue(true);
        await expect(
          service.assertCanViewCourse({ id: 3, roles: [role], orgId: 1 }, 1, 5),
        ).rejects.toThrow(ForbiddenException);
      }
    });
  });

  describe('assertCanViewOrg', () => {
    it('lets an org admin view their own org', () => {
      expect(() =>
        service.assertCanViewOrg({ id: 1, roles: ['admin'], orgId: 1 }, 1),
      ).not.toThrow();
    });

    it('gives 403 to an org admin asking for another org', () => {
      expect(() =>
        service.assertCanViewOrg({ id: 1, roles: ['admin'], orgId: 1 }, 2),
      ).toThrow(ForbiddenException);
    });

    it('lets a super admin view any org', () => {
      expect(() =>
        service.assertCanViewOrg(
          { id: 1, roles: ['super_admin'], orgId: 1 },
          2,
        ),
      ).not.toThrow();
    });

    it('gives 403 to non-admins in the same org', () => {
      expect(() =>
        service.assertCanViewOrg({ id: 1, roles: ['student'], orgId: 1 }, 1),
      ).toThrow(ForbiddenException);
      expect(() =>
        service.assertCanViewOrg({ id: 1, roles: ['instructor'], orgId: 1 }, 1),
      ).toThrow(ForbiddenException);
    });
  });

  describe('cancelSession', () => {
    const HOUR = 60 * 60 * 1000;
    const REASON = 'Mentor has a family emergency';
    const orgAdmin = { id: 7, roles: ['admin'], orgId: 1 };

    let applyCancellation: jest.Mock;
    let sendEmail: jest.Mock;
    let svc: AdminMentorSessionService;

    const session = (startInMs: number, durationMs = HOUR, orgId = 1) => ({
      organizationId: orgId,
      bootcampId: 5,
      slotId: 99,
      slotStart: new Date(Date.now() + startInMs),
      slotEnd: new Date(Date.now() + startInMs + durationMs),
      mentorName: 'Mentor',
      mentorEmail: 'mentor@example.com',
      studentName: 'Student',
      studentEmail: 'student@example.com',
    });

    // booking lookup, course-in-org lookup, mentorship-enabled lookup
    const queue = (s: any, mentorshipOn = true) => {
      selectResults.length = 0;
      selectResults.push([s], [{ id: 5 }], mentorshipOn ? [{ id: 1 }] : []);
    };

    beforeEach(() => {
      // Runs the beforeCancel checks against a still-open, unlocked booking.
      applyCancellation = jest.fn(async (_id, _reason, _by, opts) => {
        await opts.beforeCancel({ slotAvailabilityId: 99, completedAt: null });
        return { message: 'Booking cancelled successfully.' };
      });
      sendEmail = jest.fn().mockResolvedValue(undefined);
      svc = new AdminMentorSessionService(
        { applyCancellation } as any,
        { sendEmail } as any,
        {} as any,
      );
    });

    it.each([
      ['24+ hours away', 48 * HOUR],
      ['under 24 hours away', 2 * HOUR],
      ['live (started 10 min ago)', -10 * 60 * 1000],
    ])('accepts a session %s', async (_label, startIn) => {
      queue(session(startIn));
      const out = await svc.cancelSession(orgAdmin, 1, REASON);
      expect(out.creditReturned).toBe(true);
      expect(applyCancellation).toHaveBeenCalledWith(
        1,
        REASON,
        'admin',
        expect.any(Object),
      );
    });

    it('rejects a session that has ended', async () => {
      queue(session(-2 * HOUR));
      await expect(svc.cancelSession(orgAdmin, 1, REASON)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects a session the mentor already completed', () => {
      expect(() =>
        svc.assertCancellableAt(
          { slotEnd: new Date(Date.now() + HOUR), completedAt: new Date() },
          new Date(),
        ),
      ).toThrow(BadRequestException);
    });

    it.each([['123456789'], ['   12345678   '], [''], [undefined as any]])(
      'rejects reason %p (under 10 characters)',
      async (reason) => {
        await expect(svc.cancelSession(orgAdmin, 1, reason)).rejects.toThrow(
          BadRequestException,
        );
        expect(applyCancellation).not.toHaveBeenCalled();
      },
    );

    it('tells the student and mentor, both with the reason', async () => {
      queue(session(48 * HOUR));
      await svc.cancelSession(orgAdmin, 1, REASON);

      const opts = applyCancellation.mock.calls[0][3];
      expect(opts.studentMessage).toContain(REASON);
      expect(opts.studentMessage).toContain('credit has been returned');
      expect(opts.mentorMessage).toContain(REASON);

      expect(sendEmail).toHaveBeenCalledTimes(2);
      const recipients = sendEmail.mock.calls.map((c) => c[0]);
      expect(recipients).toEqual(
        expect.arrayContaining(['student@example.com', 'mentor@example.com']),
      );
      for (const call of sendEmail.mock.calls) {
        expect(call[3].reason).toBe(REASON);
      }
    });

    it('escapes HTML in the reason before emailing it', async () => {
      queue(session(48 * HOUR));
      await svc.cancelSession(orgAdmin, 1, '<b>bad</b> & sad reason');
      expect(sendEmail.mock.calls[0][3].reason).toBe(
        '&lt;b&gt;bad&lt;/b&gt; &amp; sad reason',
      );
    });

    it('gives 403 to an admin from another organisation', async () => {
      queue(session(48 * HOUR, HOUR, 2));
      await expect(svc.cancelSession(orgAdmin, 1, REASON)).rejects.toThrow(
        ForbiddenException,
      );
      expect(applyCancellation).not.toHaveBeenCalled();
    });

    it('lets a super admin cancel in any organisation', async () => {
      queue(session(48 * HOUR, HOUR, 2));
      await svc.cancelSession(
        { id: 1, roles: ['super_admin'], orgId: 1 },
        1,
        REASON,
      );
      expect(applyCancellation).toHaveBeenCalled();
    });

    it('gives 403 to a non-admin', async () => {
      await expect(
        svc.cancelSession(
          { id: 1, roles: ['instructor'], orgId: 1 },
          1,
          REASON,
        ),
      ).rejects.toThrow(ForbiddenException);
    });

    it('gives 403 when mentorship is off for the course', async () => {
      queue(session(48 * HOUR), false);
      await expect(svc.cancelSession(orgAdmin, 1, REASON)).rejects.toThrow(
        ForbiddenException,
      );
      expect(applyCancellation).not.toHaveBeenCalled();
    });

    it('gives 409 if the session was rescheduled mid-cancel', async () => {
      queue(session(48 * HOUR));
      applyCancellation.mockImplementation(async (_i, _r, _b, opts) =>
        opts.beforeCancel({ slotAvailabilityId: 123, completedAt: null }),
      );
      await expect(svc.cancelSession(orgAdmin, 1, REASON)).rejects.toThrow(
        ConflictException,
      );
    });
  });

  describe('answerReschedule (admin answers for the mentor)', () => {
    const orgAdmin = { id: 7, roles: ['admin'], orgId: 1 };
    const superAdmin = { id: 8, roles: ['super_admin'], orgId: null };
    let acceptReschedule: jest.Mock;
    let declineReschedule: jest.Mock;
    let svc: AdminMentorSessionService;

    const booking = (orgId = 1, bootcampId: number | null = 5) => ({
      organizationId: orgId,
      bootcampId,
      studentName: 'Pooja',
      slotStart: new Date('2026-12-20T05:00:00Z'),
      slotEnd: new Date('2026-12-20T05:30:00Z'),
      proposedStart: new Date('2026-12-22T05:00:00Z'),
      proposedEnd: new Date('2026-12-22T05:30:00Z'),
    });
    // booking lookup, course-in-org lookup, mentorship-enabled lookup
    const queue = (b: any, mentorshipOn = true) => {
      selectResults.length = 0;
      selectResults.push([b], [{ id: 5 }], mentorshipOn ? [{ id: 1 }] : []);
    };

    beforeEach(() => {
      acceptReschedule = jest
        .fn()
        .mockResolvedValue({ message: 'Reschedule accepted successfully.' });
      declineReschedule = jest
        .fn()
        .mockResolvedValue({ message: 'Reschedule declined.' });
      svc = new AdminMentorSessionService(
        { acceptReschedule, declineReschedule } as any,
        {} as any,
        {} as any,
      );
    });

    it('accepts with no mentor check and tells both sides it was the Zuvy team', async () => {
      queue(booking());
      const out = await svc.answerReschedule(orgAdmin, 5, 1, 'accept');
      expect(acceptReschedule).toHaveBeenCalledWith(1, undefined, undefined, {
        studentMessage:
          'The Zuvy team accepted your reschedule request. New session: 22 Dec 2026, 10:30 am - 11:00 am IST.',
        mentorMessage:
          "The Zuvy team accepted Pooja's reschedule request. The session moved to 22 Dec 2026, 10:30 am - 11:00 am IST.",
      });
      expect(out).toMatchObject({
        bookingId: 1,
        organizationId: 1,
        decision: 'accept',
        answeredBy: 'admin',
      });
    });

    it('declines and keeps the original time in the messages', async () => {
      queue(booking());
      await svc.answerReschedule(orgAdmin, 5, 1, 'decline');
      expect(declineReschedule.mock.calls[0][3].studentMessage).toBe(
        'The Zuvy team declined your reschedule request. Your session stays on 20 Dec 2026, 10:30 am - 11:00 am IST.',
      );
      expect(acceptReschedule).not.toHaveBeenCalled();
    });

    it('lets a super admin answer in any organisation', async () => {
      queue(booking(42));
      await svc.answerReschedule(superAdmin, 5, 1, 'accept');
      expect(acceptReschedule).toHaveBeenCalled();
    });

    it.each([['instructor'], ['ops']])('gives 403 to %s', async (role) => {
      await expect(
        svc.answerReschedule(
          { id: 1, roles: [role], orgId: 1 },
          5,
          1,
          'accept',
        ),
      ).rejects.toThrow(ForbiddenException);
      expect(acceptReschedule).not.toHaveBeenCalled();
    });

    it('gives 403 for another organisation', async () => {
      queue(booking(2));
      await expect(
        svc.answerReschedule(orgAdmin, 5, 1, 'accept'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('gives 403 when mentorship is off for the course', async () => {
      queue(booking(), false);
      await expect(
        svc.answerReschedule(orgAdmin, 5, 1, 'decline'),
      ).rejects.toThrow(ForbiddenException);
      expect(declineReschedule).not.toHaveBeenCalled();
    });

    it('gives 404 for a booking of another course', async () => {
      queue(booking(1, 6));
      await expect(
        svc.answerReschedule(orgAdmin, 5, 1, 'accept'),
      ).rejects.toThrow(NotFoundException);
    });
  });
});
