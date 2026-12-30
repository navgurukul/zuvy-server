import {
  BookingEmailInput,
  buildMentorBookingEmail,
  buildStudentBookingEmail,
} from './booking-email.util';

// Same filling as TemplateService.render.
const render = (template: string, data: Record<string, string>) =>
  template.replace(/\{\{(\w+)\}\}/g, (m, k) =>
    data[k] !== undefined ? data[k] : m,
  );

const input: BookingEmailInput = {
  studentName: 'Asha Rao',
  studentEmail: 'asha@example.org',
  mentorName: 'Priya Sahu',
  mentorEmail: 'priya@example.org',
  sessionTime: '10 Dec 2026, 10:30 am - 11:00 am',
  studentJoinUrl: 'https://zoom.us/w/123?tk=ASHA&uuid=x',
  appBaseUrl: 'https://app.zuvy.org/',
  noticeHours: 72,
  joinOpenMinutes: 10,
};

describe('booking confirmation emails', () => {
  describe('student', () => {
    it('goes to the student, with their own Join link and the rules from the config', () => {
      const email = buildStudentBookingEmail(input)!;
      const html = render(email.template, email.data);
      expect(email.to).toBe('asha@example.org');
      expect(email.subject).toBe(
        'Your mentorship session with Priya Sahu is booked',
      );
      expect(html).toContain('Hi Asha,');
      expect(html).toContain('10 Dec 2026, 10:30 am - 11:00 am');
      expect(html).toContain('href="https://zoom.us/w/123?tk=ASHA&amp;uuid=x"');
      expect(html).toContain('https://app.zuvy.org/student/sessions');
      expect(html).toContain('from 10 minutes before the start');
      expect(html).toContain('up to 72 hours before');
      expect(html).not.toMatch(/\{\{\w+\}\}/);
    });

    it('without a Join link it only points to My Sessions', () => {
      const email = buildStudentBookingEmail({
        ...input,
        studentJoinUrl: null,
      })!;
      const html = render(email.template, email.data);
      expect(html).not.toContain('Join Zoom meeting');
      expect(html).toContain('My Sessions');
    });

    it('escapes names (no HTML injection) and skips a student with no email', () => {
      const email = buildStudentBookingEmail({
        ...input,
        mentorName: '<b>Evil</b>',
      })!;
      expect(render(email.template, email.data)).toContain(
        '&lt;b&gt;Evil&lt;/b&gt;',
      );
      expect(
        buildStudentBookingEmail({ ...input, studentEmail: null }),
      ).toBeNull();
    });
  });

  describe('mentor', () => {
    it('goes to the mentor, says who booked, and has no Zoom link (it would join as a guest)', () => {
      const email = buildMentorBookingEmail(input)!;
      const html = render(email.template, email.data);
      expect(email.to).toBe('priya@example.org');
      expect(email.subject).toBe(
        'New mentorship session booked: Asha Rao, 10 Dec 2026, 10:30 am - 11:00 am',
      );
      expect(html).toContain('Hi Priya,');
      expect(html).toContain('<strong>Asha Rao</strong> booked');
      expect(html).toContain(
        'https://app.zuvy.org/instructor/mentorsDashboard/sessions',
      );
      expect(html).toContain('Join opens 10 minutes before');
      expect(html).toContain('up to 72 hours before');
      expect(html).not.toContain('zoom.us');
      expect(html).not.toMatch(/\{\{\w+\}\}/);
    });

    it('works without an app URL and skips a mentor with no email', () => {
      const email = buildMentorBookingEmail({ ...input, appBaseUrl: null })!;
      expect(render(email.template, email.data)).not.toContain(
        'Open my Sessions',
      );
      expect(
        buildMentorBookingEmail({ ...input, mentorEmail: null }),
      ).toBeNull();
    });
  });
});
