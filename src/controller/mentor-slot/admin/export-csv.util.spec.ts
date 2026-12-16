import {
  EXPORT_COLUMNS,
  attachmentHeader,
  courseSessionToExportRow,
  toCsv,
} from './export-csv.util';

describe('server-written mentorship CSV', () => {
  const cols = [
    { key: 'bookingId', label: 'Booking ID' },
    { key: 'studentFeedback', label: 'Student feedback' },
    { key: 'cancelledBy', label: 'Cancelled by' },
  ];

  it('BOM, quoted header and rows, CRLF; Ops cancellations read "Ops"', () => {
    const csv = toCsv(cols, [
      {
        bookingId: 7,
        studentFeedback: 'Said "great", thanks',
        cancelledBy: 'admin',
      },
      { bookingId: 8, studentFeedback: null, cancelledBy: undefined },
    ]);
    expect(csv.startsWith('﻿')).toBe(true);
    expect(csv.slice(1).split('\r\n')).toEqual([
      '"Booking ID","Student feedback","Cancelled by"',
      '"7","Said ""great"", thanks","Ops"',
      '"8","",""',
    ]);
  });

  it('text that Sheets would run as a formula is written as text', () => {
    const csv = toCsv(cols, [
      {
        bookingId: 1,
        studentFeedback: '=HYPERLINK("http://x")',
        cancelledBy: null,
      },
      { bookingId: 2, studentFeedback: '@SUM(A1)', cancelledBy: null },
    ]);
    expect(csv).toContain('"\'=HYPERLINK(""http://x"")"');
    expect(csv).toContain('"\'@SUM(A1)"');
  });

  it('download header keeps an ASCII name and the UTF-8 one', () => {
    expect(attachmentHeader('mentorship-sessions_all-time.csv')).toBe(
      `attachment; filename="mentorship-sessions_all-time.csv"; filename*=UTF-8''mentorship-sessions_all-time.csv`,
    );
  });

  it('a course-tab session maps onto the 28 export columns, in IST', () => {
    const row = courseSessionToExportRow({
      bookingId: 9,
      courseName: 'JEE',
      batchName: 'Gama',
      mentor: { name: 'M', email: 'm@x' },
      student: { name: 'S', email: 's@x' },
      creditsUsed: 1,
      creditsLeft: 2,
      slotStart: '2026-12-04T10:45:00.000Z', // 4:15 pm IST
      slotEnd: '2026-12-04T11:30:00.000Z',
      sessionStatus: 'action_needed',
      attendanceStatus: 'BOTH_ATTENDED',
      studentAttendance: {
        joinedAt: '2026-12-04T10:47:00.000Z',
        lateByMinutes: 2,
      },
      mentorAttendance: {
        joinedAt: '2026-12-04T10:44:00.000Z',
        lateByMinutes: 0,
      },
      cancelledBy: null,
      mentorFeedback: { notes: 'Good', areasOfImprovement: 'Pace' },
      studentFeedback: { notes: 'Helpful' },
      bookedAt: '2026-12-01T04:30:00.000Z',
    });
    expect(Object.keys(row)).toEqual(EXPORT_COLUMNS.map((c) => c.key));
    expect(row).toMatchObject({
      sessionDate: '2026-12-04',
      start: '16:15',
      end: '17:00',
      status: 'Action needed',
      joinStatus: 'Joined late (2 min)',
      studentJoinedAt: '2026-12-04 16:17',
      bookedAt: '2026-12-01 10:00',
      mentorNotes: 'Good',
      areasToImprove: 'Pace',
      studentFeedback: 'Helpful',
    });
  });
});
