import {
  studentMeetingLink,
  withoutHostZoomFields,
  withoutStudentJoinUrl,
} from './booking-response.util';

describe('withoutHostZoomFields', () => {
  it('removes the Zoom host link and password and keeps everything else', () => {
    const booking = {
      id: 7,
      meetingLink: 'https://zoom.us/j/123?pwd=abc',
      zoomStartUrl: 'https://zoom.us/s/123?zak=host-token',
      zoomPassword: 'secret',
      zoomMeetingId: '123',
      status: 'confirmed',
    };

    const safe = withoutHostZoomFields(booking);

    expect(safe).toEqual({
      id: 7,
      meetingLink: 'https://zoom.us/j/123?pwd=abc',
      zoomMeetingId: '123',
      status: 'confirmed',
    });
    expect('zoomStartUrl' in safe).toBe(false);
    expect('zoomPassword' in safe).toBe(false);
  });

  it('does not mutate the original booking', () => {
    const booking = { id: 1, zoomStartUrl: 'host', zoomPassword: 'pw' };
    withoutHostZoomFields(booking);
    expect(booking.zoomStartUrl).toBe('host');
  });
});

describe("the student's own registered link", () => {
  const booking = {
    id: 7,
    meetingLink: 'https://zoom.us/j/123?pwd=abc',
    studentJoinUrl: 'https://zoom.us/w/123?tk=student-token',
  };

  it('the student joins with their registered link when there is one', () => {
    expect(studentMeetingLink(booking)).toBe(
      'https://zoom.us/w/123?tk=student-token',
    );
  });

  it("falls back to the meeting's link for older bookings", () => {
    expect(studentMeetingLink({ ...booking, studentJoinUrl: null })).toBe(
      'https://zoom.us/j/123?pwd=abc',
    );
    expect(studentMeetingLink({ meetingLink: null })).toBeNull();
  });

  it('is removed for anyone else (whoever opens it joins as the student)', () => {
    const safe = withoutStudentJoinUrl(booking);
    expect('studentJoinUrl' in safe).toBe(false);
    expect(safe.meetingLink).toBe('https://zoom.us/j/123?pwd=abc');
    expect(booking.studentJoinUrl).toBeDefined();
  });
});
