/**
 * Booking confirmation emails for the student and the mentor. Kept apart from
 * MentorSlotService (no database or Nest imports) so they can be unit-tested.
 *
 * The templates use the email service's {{placeholder}} filling, which does
 * not escape, so every value is HTML-escaped here.
 */

export interface BookingEmailInput {
  studentName: string | null | undefined;
  studentEmail: string | null | undefined;
  mentorName: string | null | undefined;
  mentorEmail: string | null | undefined;
  /** "3 Dec 2026, 5:30 pm - 6:00 pm" (IST) */
  sessionTime: string;
  /** The student's own registered Zoom link, else the meeting's link. */
  studentJoinUrl: string | null | undefined;
  /** Zuvy front end, e.g. https://app.zuvy.org (no trailing slash needed). */
  appBaseUrl: string | null | undefined;
  /** From the mentorship config (rules are never hard-coded). */
  noticeHours: number;
  joinOpenMinutes: number;
}

export interface BookingEmail {
  to: string;
  subject: string;
  template: string;
  data: Record<string, string>;
}

const escapeHtml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const firstName = (name: string | null | undefined, fallback: string) =>
  (name || '').trim().split(/\s+/)[0] || fallback;

const appLink = (base: string | null | undefined, path: string) =>
  base ? `${base.replace(/\/+$/, '')}${path}` : null;

const button = (hrefPlaceholder: string, label: string) =>
  `<a href="{{${hrefPlaceholder}}}" style="background: #4ade80; color: #1a1a2e; padding: 10px 20px; border-radius: 4px; text-decoration: none; font-size: 14px; font-weight: 700; display: inline-block;">${label}</a>`;

const layout = (
  body: string,
) => `<div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; background: #f4f4f4; padding: 24px; border-radius: 8px;">
  <div style="background: #ffffff; padding: 16px 24px; border-radius: 6px 6px 0 0; border-bottom: 3px solid #4ade80;">
    <img src="https://dev.app.zuvy.org/_next/image?url=%2Fzuvy-logo-horizontal.png&w=256&q=75" alt="Zuvy" style="height: 40px; display: block;" />
  </div>
  <div style="background: #ffffff; padding: 28px 24px; border-radius: 0 0 6px 6px; border: 1px solid #e5e7eb; color: #1a1a2e; font-size: 14px; line-height: 1.6;">
${body}
  </div>
  <p style="text-align: center; color: #9CA3AF; font-size: 12px; margin-top: 16px;">© Zuvy by NavGurukul</p>
</div>`;

/** To the student: session details and their own Join link. */
export function buildStudentBookingEmail(
  input: BookingEmailInput,
): BookingEmail | null {
  if (!input.studentEmail) return null;
  const mentor = (input.mentorName || '').trim() || 'your mentor';
  const sessionsUrl = appLink(input.appBaseUrl, '/student/sessions');
  const parts = [
    `<p>Hi {{studentFirstName}},</p>`,
    `<p>Your mentorship session with <strong>{{mentorName}}</strong> is booked for <strong>{{sessionTime}}</strong> (IST).</p>`,
  ];
  if (input.studentJoinUrl) {
    parts.push(
      `<p>${button('joinUrl', 'Join Zoom meeting')}</p>`,
      `<p style="color: #6B7280;">This link is just for you: it joins you under your own name, with no registration form. Please don't share it.</p>`,
    );
  }
  parts.push(
    sessionsUrl
      ? `<p>You can also join from <a href="{{sessionsUrl}}">My Sessions</a> in Zuvy, from {{joinOpenMinutes}} minutes before the start.</p>`
      : `<p>You can also join from My Sessions in Zuvy, from {{joinOpenMinutes}} minutes before the start.</p>`,
    `<p style="color: #6B7280;">Need to change it? You can reschedule or cancel from My Sessions up to {{noticeHours}} hours before the session. After that, write to team@zuvy.org.</p>`,
  );
  return {
    to: input.studentEmail,
    subject: `Your mentorship session with ${mentor} is booked`,
    template: layout(parts.join('\n')),
    data: {
      studentFirstName: escapeHtml(firstName(input.studentName, 'there')),
      mentorName: escapeHtml(mentor),
      sessionTime: escapeHtml(input.sessionTime),
      joinUrl: escapeHtml(input.studentJoinUrl || ''),
      sessionsUrl: escapeHtml(sessionsUrl || ''),
      joinOpenMinutes: String(input.joinOpenMinutes),
      noticeHours: String(input.noticeHours),
    },
  };
}

/**
 * To the mentor: who booked and when. No Zoom link: the meeting's link would
 * let them in as a guest, not the host. They start it from their Zuvy
 * Sessions page, which opens Zoom as the host.
 */
export function buildMentorBookingEmail(
  input: BookingEmailInput,
): BookingEmail | null {
  if (!input.mentorEmail) return null;
  const student = (input.studentName || '').trim() || 'A student';
  const sessionsUrl = appLink(
    input.appBaseUrl,
    '/instructor/mentorsDashboard/sessions',
  );
  const parts = [
    `<p>Hi {{mentorFirstName}},</p>`,
    `<p><strong>{{studentName}}</strong> booked a mentorship session with you for <strong>{{sessionTime}}</strong> (IST).</p>`,
    sessionsUrl ? `<p>${button('sessionsUrl', 'Open my Sessions')}</p>` : '',
    `<p>Start the meeting from your Sessions page in Zuvy: Join opens {{joinOpenMinutes}} minutes before the start and signs you in to Zoom as the host.</p>`,
    `<p style="color: #6B7280;">If you can't make it, you can cancel from your Sessions page up to {{noticeHours}} hours before the session. After that, write to team@zuvy.org.</p>`,
  ].filter(Boolean);
  return {
    to: input.mentorEmail,
    subject: `New mentorship session booked: ${student}, ${input.sessionTime}`,
    template: layout(parts.join('\n')),
    data: {
      mentorFirstName: escapeHtml(firstName(input.mentorName, 'there')),
      studentName: escapeHtml(student),
      sessionTime: escapeHtml(input.sessionTime),
      sessionsUrl: escapeHtml(sessionsUrl || ''),
      joinOpenMinutes: String(input.joinOpenMinutes),
      noticeHours: String(input.noticeHours),
    },
  };
}
