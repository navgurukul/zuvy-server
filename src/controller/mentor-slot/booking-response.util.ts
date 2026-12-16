// zoomStartUrl logs whoever opens it into the meeting as the host, and
// zoomPassword is only needed by the host. Students join through meetingLink,
// so neither field may appear in a response sent to a student.
export function withoutHostZoomFields<T extends Record<string, any>>(
  booking: T,
): Omit<T, 'zoomStartUrl' | 'zoomPassword'> {
  const safe = { ...booking };
  delete safe.zoomStartUrl;
  delete safe.zoomPassword;
  return safe;
}

// studentJoinUrl is the student's own registered Zoom link: whoever opens it
// joins as the student (their name and email), so only the booking's student
// may receive it. Everyone else gets meetingLink.

/** The link the booking's student joins with: their own registered link if there is one. */
export function studentMeetingLink(booking: {
  studentJoinUrl?: string | null;
  meetingLink?: string | null;
}): string | null {
  return booking.studentJoinUrl || booking.meetingLink || null;
}

/** For anyone but the booking's student (the mentor, admins). */
export function withoutStudentJoinUrl<T extends Record<string, any>>(
  booking: T,
): Omit<T, 'studentJoinUrl'> {
  const safe = { ...booking };
  delete safe.studentJoinUrl;
  return safe;
}
