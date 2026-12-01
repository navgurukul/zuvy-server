import * as ExcelJS from 'exceljs';
import {
  BuiltReport,
  COLUMN_SOURCES,
  REPORT_EPOCH,
  buildWorkbook,
  periodLabel,
  reportFileName,
} from './afe-report.excel';
import { REPORT_COLUMNS, ReportRow } from './afe-report.rows';

const row: ReportRow = {
  studentName: 'Chaganti Chandrika',
  studentId: '73302',
  email: 'chandrika@example.com',
  state: '',
  city: '',
  schoolName: '',
  schoolUdise: '',
  grade: '8',
  schoolType: 'KGBV',
  courseContent: 'Robotics Fulfillment Center Tour',
  tourId: 'CT-L-FC-01',
  distributionChannelHostId: 'AFE-IN-FC-ZVY-TE-2025',
  sessionId: 'CT_IN_20261028_36060100101_0000001',
  completionDate: new Date('2026-10-28T14:43:14.000Z'), // 8:13:14 PM IST
  studentCount: 4,
  dataCollectionMethod: 'Classroom aggregation',
  unitType: 'Students',
  csatAvg: 5,
  itpAvg: 4,
  npsScore: 8,
  totalWatchTimeSeconds: 4641,
  sessionCompletedFlag: 1,
  teacherFeedbackText: '',
  dataSource: 'Zuvy Platform',
  facilitatorName: '',
  language: 'Telugu',
  partnerName: 'Zuvy',
};

const report = (over: Partial<BuiltReport> = {}): BuiltReport => ({
  from: new Date('2026-11-17T03:35:00.000Z'), // 17 Nov 9:05 AM IST
  to: new Date('2026-11-20T03:35:00.000Z'), // 20 Nov 9:05 AM IST
  generatedAt: new Date('2026-11-20T03:35:01.000Z'),
  rows: [row],
  notes: ['A note'],
  ...over,
});

async function read(buffer: Buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as any); // exceljs' Buffer type predates Node 22's
  return wb;
}

describe('buildWorkbook', () => {
  it('writes the 27 columns in order, then one row per finished tour', async () => {
    const wb = await read(await buildWorkbook(report()));
    const sheet = wb.getWorksheet('Report');
    const headers = (sheet.getRow(1).values as any[]).slice(1);
    expect(headers).toEqual([
      'Student Name',
      'Student ID',
      'Email',
      'State',
      'City',
      'School name',
      'School UDISE',
      "Student's grade",
      'Enter school type',
      'Course content',
      'Tour_ID',
      'Distribution_Channel_Host_ID',
      'Session ID',
      'completion_date',
      'student_count',
      'data_collection_method',
      'unit_type',
      'csat_avg',
      'itp_avg',
      'nps_score',
      'total_watch_time_seconds',
      'session_completed_flag',
      'teacher_feedback_text',
      'data_source',
      'facilitator_name',
      'language',
      'partner_name',
    ]);
    expect(sheet.rowCount).toBe(2);
    const data = sheet.getRow(2);
    expect(data.getCell(1).value).toBe('Chaganti Chandrika');
    expect(data.getCell(2).value).toBe('73302'); // text, not a number
    expect(data.getCell(11).value).toBe('CT-L-FC-01');
    expect(data.getCell(12).value).toBe('AFE-IN-FC-ZVY-TE-2025');
    expect(data.getCell(15).value).toBe(4); // student_count
    expect(data.getCell(18).value).toBe(5); // csat_avg
    expect(data.getCell(19).value).toBe(4); // itp_avg
    expect(data.getCell(20).value).toBe(8); // nps_score: the 0-10 rating
    expect(data.getCell(21).value).toBe(4641);
    expect(data.getCell(22).value).toBe(1);
  });

  it('writes completion_date as an Excel date showing India time', async () => {
    const wb = await read(await buildWorkbook(report()));
    const cell = wb.getWorksheet('Report').getRow(2).getCell(14);
    expect((cell.value as Date).toISOString()).toBe('2026-10-28T20:13:14.000Z');
    expect(cell.numFmt).toBe('mm/dd/yyyy", "h:mm:ss AM/PM');
  });

  it('scores show two decimals, and an unanswered score is an empty cell', async () => {
    const wb = await read(
      await buildWorkbook(
        report({
          rows: [row, { ...row, csatAvg: null, itpAvg: null, npsScore: null }],
        }),
      ),
    );
    const sheet = wb.getWorksheet('Report');
    for (const col of [18, 19, 20]) {
      expect(sheet.getRow(2).getCell(col).numFmt).toBe('0.00');
      expect(sheet.getRow(3).getCell(col).value).toBeNull();
    }
  });

  it('has an explanation sheet with the period, notes and every column', async () => {
    const wb = await read(await buildWorkbook(report()));
    const about = wb.getWorksheet('About this report');
    const text = about.getSheetValues().flat().filter(Boolean).join('\n');
    expect(text).toContain('17 Nov 2026');
    expect(text).toContain('A note');
    expect(text).toContain(
      'CSAT 5.00 (1 answer), ITP 4.00 (1 answer), NPS 0.00 (1 answer)',
    );
    for (const c of REPORT_COLUMNS) {
      expect(text).toContain(c.header);
      expect(COLUMN_SOURCES[c.header]).toBeTruthy();
    }
  });

  it('an empty report still has the header row', async () => {
    const wb = await read(await buildWorkbook(report({ rows: [] })));
    expect(wb.getWorksheet('Report').rowCount).toBe(1);
  });
});

describe('labels', () => {
  it('file name and period, for a regular and the first report', () => {
    expect(reportFileName(report())).toBe(
      'AFE-Career-Tours-report_2026-11-17_to_2026-11-20.xlsx',
    );
    expect(reportFileName(report({ from: REPORT_EPOCH }))).toBe(
      'AFE-Career-Tours-report_up-to_2026-11-20.xlsx',
    );
    // A period ending exactly at midnight is named after its last full day.
    expect(
      reportFileName(report({ to: new Date('2026-11-19T18:30:00.000Z') })),
    ).toBe('AFE-Career-Tours-report_2026-11-17_to_2026-11-19.xlsx');
    expect(periodLabel(report({ from: REPORT_EPOCH }))).toMatch(
      /^from the start to 20 Nov 2026/,
    );
    expect(periodLabel(report())).toMatch(
      /^17 Nov 2026, 9:05 am to 20 Nov 2026, 9:05 am$/i,
    );
  });
});
