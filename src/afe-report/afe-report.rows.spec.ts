import { AFE_FORMS } from './__fixtures__/afe-forms.fixture';
import { FormAnswer, FormQuestion } from './afe-report.forms';
import {
  ChapterRow,
  LearnerInfo,
  ReportInputs,
  TOPIC,
  answerKey,
  assembleTours,
  buildReportRows,
  chapterKey,
  distributionChannelHostIdOf,
  istDate,
  istDayNumber,
  istHour,
  istMidnight,
  istWallClock,
  languageOf,
  overallScores,
  overallScoresText,
  productNameOf,
  reportNotes,
  sessionAt,
  tourIdOf,
} from './afe-report.rows';

// A Hindi Robotics tour: sign-up form, three videos (one without a length),
// a quiz, the feedback form and the certificate chapter.
const SIGNUP = AFE_FORMS.Hindi.signup;
const FEEDBACK = AFE_FORMS.Hindi.feedback;
const chapter = (over: Partial<ChapterRow>): ChapterRow => ({
  bootcampId: 131,
  bootcampName: 'AFE-Career-Tours(Hindi)',
  bootcampLanguage: 'English', // wrong in production; the name is used instead
  moduleId: 323,
  moduleName: 'Robotics Fulfillment Center Tour (Hindi)',
  chapterId: 0,
  topicId: TOPIC.VIDEO,
  order: 0,
  videoDurationSeconds: null,
  formQuestions: null,
  ...over,
});
const CHAPTERS: ChapterRow[] = [
  chapter({
    chapterId: 10,
    order: 1,
    topicId: TOPIC.FORM,
    formQuestions: SIGNUP.map((q) => q.id),
  }),
  chapter({ chapterId: 11, order: 2, videoDurationSeconds: 244 }),
  chapter({ chapterId: 12, order: 3, videoDurationSeconds: 160 }),
  chapter({ chapterId: 13, order: 4, topicId: 4 }),
  chapter({ chapterId: 14, order: 5, videoDurationSeconds: null }),
  chapter({
    chapterId: 15,
    order: 6,
    topicId: TOPIC.FORM,
    formQuestions: FEEDBACK.map((q) => q.id),
  }),
  chapter({ chapterId: 16, order: 7, topicId: 10 }),
  // A module with a single form can't be finished: skipped.
  chapter({
    moduleId: 999,
    moduleName: 'Draft tour',
    chapterId: 90,
    order: 1,
    topicId: TOPIC.FORM,
    formQuestions: [SIGNUP[0].id],
  }),
];
const QUESTIONS: FormQuestion[] = [...SIGNUP, ...FEEDBACK];

// Hindi sign-up: Q1 role (1 = student, 2 = teacher), Q2 name, Q3 email,
// Q4 grade, Q5 school type, Q6 student count.
// Hindi feedback: Q1 interest (1 = A lot), Q5 stars (1 = 5 stars),
// Q6 recommend, Q3/Q4 free text.
function answersFor(
  userId: number,
  a: {
    role: number;
    name?: string;
    email?: string;
    grades: number[];
    school: number;
    count: string;
    interest?: number;
    stars?: number;
    recommend?: string;
    best?: string;
    improve?: string;
  },
) {
  const map = new Map<string, FormAnswer>();
  const set = (q: FormQuestion, v: FormAnswer) =>
    map.set(answerKey(userId, q.id), v);
  set(SIGNUP[0], { chosenOptions: [a.role], answer: null });
  set(SIGNUP[1], { chosenOptions: [], answer: a.name ?? null });
  set(SIGNUP[2], { chosenOptions: [], answer: a.email ?? null });
  set(SIGNUP[3], { chosenOptions: a.grades, answer: null });
  set(SIGNUP[4], { chosenOptions: [a.school], answer: null });
  set(SIGNUP[5], { chosenOptions: [], answer: a.count });
  if (a.interest)
    set(FEEDBACK[0], { chosenOptions: [a.interest], answer: null });
  if (a.stars) set(FEEDBACK[4], { chosenOptions: [a.stars], answer: null });
  set(FEEDBACK[5], { chosenOptions: [], answer: a.recommend ?? null });
  set(FEEDBACK[2], { chosenOptions: [], answer: a.best ?? null });
  set(FEEDBACK[3], { chosenOptions: [], answer: a.improve ?? null });
  return map;
}

const learner = (over: Partial<LearnerInfo>): LearnerInfo => ({
  name: null,
  email: null,
  state: null,
  city: null,
  schoolName: null,
  udiseCode: null,
  ...over,
});

describe('assembleTours', () => {
  const { tours, skipped } = assembleTours(CHAPTERS, QUESTIONS);

  it('uses the first form as sign-up and the last as feedback', () => {
    const tour = tours.get(323);
    expect(tour.signup.chapterId).toBe(10);
    expect(tour.feedback.chapterId).toBe(15);
    expect(tour.signup.questions.map((q) => q.id)).toEqual(
      SIGNUP.map((q) => q.id),
    );
    expect(tour.videos.map((v) => v.chapterId)).toEqual([11, 12, 14]);
  });

  it('takes the language from the course name and the English tour name', () => {
    expect(tours.get(323).language).toBe('Hindi');
    expect(tours.get(323).productName).toBe('Robotics Fulfillment Center Tour');
  });

  it('skips modules without a feedback form', () => {
    expect(tours.has(999)).toBe(false);
    expect(skipped).toEqual([
      { moduleId: 999, moduleName: 'Draft tour', reason: 'no feedback form' },
    ]);
  });

  it('reads form_questions stored as an array or as an object', () => {
    const asObject = CHAPTERS.map((c) =>
      c.chapterId === 10
        ? {
            ...c,
            formQuestions: Object.fromEntries(
              SIGNUP.map((q, i) => [String(i), q.id]),
            ),
          }
        : c,
    );
    expect(
      assembleTours(asObject, QUESTIONS).tours.get(323).signup.questions,
    ).toHaveLength(6);
  });
});

describe('buildReportRows', () => {
  const { tours } = assembleTours(CHAPTERS, QUESTIONS);
  const finishedAt = new Date('2026-11-18T14:43:14.000Z'); // 18 Nov, 8:13:14 PM IST

  function inputs(over: Partial<ReportInputs>): ReportInputs {
    return {
      finishes: [],
      learners: new Map(),
      answers: new Map(),
      watchedVideos: new Set(),
      sessions: new Map(),
      ...over,
    };
  }

  it('fills a Student ID learner who watched in a class of 4', () => {
    const [row] = buildReportRows(
      tours,
      inputs({
        finishes: [{ userId: 7, moduleId: 323, completedAt: finishedAt }],
        learners: new Map([
          [
            7,
            learner({
              name: 'Chaganti Chandrika',
              state: 'TELANGANA',
              city: 'HYDERABAD',
              schoolName: 'ZPHS KONDAPUR',
              udiseCode: '36060100101',
            }),
          ],
        ]),
        answers: answersFor(7, {
          role: 1,
          grades: [4],
          school: 6,
          count: '4',
          interest: 2,
          stars: 2,
          recommend: '10',
        }),
        watchedVideos: new Set([
          chapterKey(7, 11),
          chapterKey(7, 12),
          chapterKey(7, 14),
        ]),
        sessions: new Map([
          [
            7,
            [
              {
                id: 'CT_IN_20261117_36060100101_0000003',
                createdAt: new Date('2026-11-17T05:00:00Z'),
              },
              {
                id: 'CT_IN_20261118_36060100101_0000001',
                createdAt: new Date('2026-11-18T14:00:00Z'),
              },
              {
                id: 'CT_IN_20261119_36060100101_0000002',
                createdAt: new Date('2026-11-19T05:00:00Z'),
              },
            ],
          ],
        ]),
      }),
    );
    expect(row).toEqual({
      studentName: 'Chaganti Chandrika',
      studentId: '7', // the numeric user id
      email: '',
      state: 'TELANGANA',
      city: 'HYDERABAD',
      schoolName: 'ZPHS KONDAPUR',
      schoolUdise: '36060100101',
      grade: '8',
      schoolType: 'KGBV',
      courseContent: 'Robotics Fulfillment Center Tour',
      tourId: 'CT-L-FC-01',
      distributionChannelHostId: 'AFE-IN-FC-ZVY-HI-2025',
      sessionId: 'CT_IN_20261118_36060100101_0000001', // the login before the finish
      completionDate: finishedAt,
      studentCount: 4,
      dataCollectionMethod: 'Classroom aggregation',
      unitType: 'Students',
      csatAvg: 4, // 4 stars
      itpAvg: 4, // "Somewhat"
      npsScore: 10, // the 0-10 rating as given
      totalWatchTimeSeconds: 404, // 244 + 160 + (no length set)
      sessionCompletedFlag: 1,
      teacherFeedbackText: '',
      dataSource: 'Zuvy Platform',
      facilitatorName: '',
      language: 'Hindi',
      partnerName: 'Zuvy',
    });
  });

  it('fills a Google learner: user id as Student ID, no school, partial watching', () => {
    const [row] = buildReportRows(
      tours,
      inputs({
        finishes: [{ userId: 73302, moduleId: 323, completedAt: finishedAt }],
        learners: new Map([
          [73302, learner({ name: 'Asha', email: 'asha@gmail.com' })],
        ]),
        answers: answersFor(73302, {
          role: 1,
          grades: [6],
          school: 1,
          count: '1',
          interest: 5,
          stars: 1,
          recommend: '6',
        }),
        watchedVideos: new Set([chapterKey(73302, 11)]),
      }),
    );
    expect(row.studentId).toBe('73302');
    expect(row.email).toBe('asha@gmail.com');
    expect([row.state, row.city, row.schoolName, row.schoolUdise]).toEqual([
      '',
      '',
      '',
      '',
    ]);
    expect(row.dataCollectionMethod).toBe('Individual');
    expect(row.csatAvg).toBe(5);
    expect(row.itpAvg).toBe(1); // "Not at all"
    expect(row.npsScore).toBe(6); // the 0-10 rating as given
    expect(row.totalWatchTimeSeconds).toBe(244);
    expect(row.sessionCompletedFlag).toBe(0);
    expect(row.sessionId).toBe('');
  });

  it('teacher watching alone: unit_type Teachers and their feedback text', () => {
    const [row] = buildReportRows(
      tours,
      inputs({
        finishes: [{ userId: 5, moduleId: 323, completedAt: finishedAt }],
        learners: new Map([[5, learner({ name: '' })]]),
        answers: answersFor(5, {
          role: 2,
          name: 'Meena Teacher',
          email: 'meena@school.in',
          grades: [2, 3],
          school: 2,
          count: '1',
          best: 'The  robots',
          improve: 'Longer videos',
        }),
      }),
    );
    expect(row.studentName).toBe('Meena Teacher'); // from the form when the account has no name
    expect(row.email).toBe('meena@school.in'); // from the form when the account has none
    expect(row.unitType).toBe('Teachers');
    expect(row.grade).toBe('6, 7');
    expect(row.schoolType).toBe('Government Aided School');
    expect(row.teacherFeedbackText).toBe(
      'Favourite part: The robots | Suggestions: Longer videos',
    );
    expect([row.csatAvg, row.itpAvg, row.npsScore]).toEqual([null, null, null]);
  });

  it('teacher with a class: unit_type stays Students', () => {
    const [row] = buildReportRows(
      tours,
      inputs({
        finishes: [{ userId: 5, moduleId: 323, completedAt: finishedAt }],
        answers: answersFor(5, {
          role: 2,
          grades: [4],
          school: 1,
          count: '35 students',
        }),
      }),
    );
    expect(row.unitType).toBe('Students');
    expect(row.studentCount).toBe(35);
  });

  it('a student never gets teacher_feedback_text, and a bad typed email is dropped', () => {
    const [row] = buildReportRows(
      tours,
      inputs({
        finishes: [{ userId: 9, moduleId: 323, completedAt: finishedAt }],
        answers: answersFor(9, {
          role: 1,
          email: 'no email',
          grades: [4],
          school: 1,
          count: '1',
          best: 'Fun',
        }),
      }),
    );
    expect(row.teacherFeedbackText).toBe('');
    expect(row.email).toBe('');
  });

  it('missing answers give empty cells, not errors', () => {
    const [row] = buildReportRows(
      tours,
      inputs({
        finishes: [{ userId: 3, moduleId: 323, completedAt: finishedAt }],
      }),
    );
    expect(row.grade).toBe('');
    expect(row.schoolType).toBe('');
    expect(row.studentCount).toBe(1);
    expect(row.unitType).toBe('Students');
    expect([row.csatAvg, row.itpAvg, row.npsScore]).toEqual([null, null, null]);
    expect(row.studentId).toBe('3');
  });

  it('ignores finishes of unknown modules and sorts by completion time', () => {
    const rows = buildReportRows(
      tours,
      inputs({
        finishes: [
          {
            userId: 2,
            moduleId: 323,
            completedAt: new Date('2026-11-19T00:00:00Z'),
          },
          {
            userId: 1,
            moduleId: 323,
            completedAt: new Date('2026-11-18T00:00:00Z'),
          },
          {
            userId: 4,
            moduleId: 12345,
            completedAt: new Date('2026-11-18T00:00:00Z'),
          },
        ],
      }),
    );
    expect(rows.map((r) => r.studentId)).toEqual(['1', '2']);
  });
});

describe('notes', () => {
  const { tours, skipped } = assembleTours(CHAPTERS, QUESTIONS);
  it('flags videos without a length in reported tours, and skipped modules', () => {
    const finishes = [{ userId: 1, moduleId: 323, completedAt: new Date() }];
    const notes = reportNotes([{} as any], finishes, tours, skipped);
    expect(notes[0]).toMatch(
      /1 video\(s\) in "Robotics Fulfillment Center Tour \(Hindi\)" have no length/,
    );
    expect(notes[1]).toMatch(/Draft tour/);
  });
  it('says when nothing was finished', () => {
    expect(reportNotes([], [], tours, [])).toEqual([
      'No tours were finished in this period.',
    ]);
  });
  it('flags a finished tour that is not in the CT Inventory', () => {
    const bengali = assembleTours(
      CHAPTERS.map((c) => ({
        ...c,
        bootcampName: 'AFE-Career-Tours(Bengali)',
      })),
      QUESTIONS,
    );
    const tour = bengali.tours.get(323);
    expect(tour.tourId).toBe('CT-L-FC-01');
    expect(tour.distributionChannelHostId).toBe('');
    const notes = reportNotes(
      [{} as any],
      [{ userId: 1, moduleId: 323, completedAt: new Date() }],
      bengali.tours,
      [],
    );
    expect(notes).toContain(
      '"Robotics Fulfillment Center Tour (Hindi)" (Bengali) is not in the CT Inventory, so its Tour_ID or Distribution_Channel_Host_ID is empty.',
    );
  });
});

describe('Tour_ID and Distribution_Channel_Host_ID', () => {
  // The client's "Navg Distributions ids and Tour ids CT Inventory" sheet.
  const INVENTORY: [string, string, string][] = [
    ['Amazon Music: Beats के पीछे के Careers (Hindi)', 'CT-L-AM-01', '2026'],
    ['AWS डेटा सेंटर टूर: Cloud Computing की खोज', 'CT-L-AWS-01', '2025'],
    ['Robotics Fulfillment Center Tour (Kannada)', 'CT-L-FC-01', '2025'],
  ];
  const LANGS: [string, string][] = [
    ['English', 'EN'],
    ['Hindi', 'HI'],
    ['Tamil', 'TA'],
    ['Telugu', 'TE'],
    ['Kannada', 'KN'],
    ['Marathi', 'MR'],
    ['Gujarati', 'GU'],
    ['Odia', 'OR'],
  ];

  it('gives all 24 inventory ids: 3 tours in 8 languages', () => {
    const ids = INVENTORY.flatMap(([module]) =>
      LANGS.map(([lang]) => distributionChannelHostIdOf(module, lang)),
    );
    expect(ids).toEqual(
      INVENTORY.flatMap(([, tourId, year]) =>
        LANGS.map(
          ([, code]) => `AFE-IN-${tourId.split('-')[2]}-ZVY-${code}-${year}`,
        ),
      ),
    );
    expect(ids).toContain('AFE-IN-AM-ZVY-EN-2026');
    expect(ids).toContain('AFE-IN-AWS-ZVY-OR-2025');
    expect(ids).toContain('AFE-IN-FC-ZVY-GU-2025');
    expect(new Set(ids).size).toBe(24);
  });

  it('Tour_ID per tour, in any language', () => {
    expect(INVENTORY.map(([module]) => tourIdOf(module))).toEqual([
      'CT-L-AM-01',
      'CT-L-AWS-01',
      'CT-L-FC-01',
    ]);
    expect(tourIdOf('Robotics ఫుల్‌ఫిల్మెంట్  సెంటర్ టూర్ (Telugu)')).toBe(
      'CT-L-FC-01',
    );
    expect(tourIdOf('Some New Tour')).toBe('');
  });

  it('empty for a language or tour not in the inventory', () => {
    expect(distributionChannelHostIdOf(INVENTORY[0][0], 'Bengali')).toBe('');
    expect(distributionChannelHostIdOf(INVENTORY[0][0], '')).toBe('');
    expect(distributionChannelHostIdOf('Some New Tour', 'Hindi')).toBe('');
    expect(distributionChannelHostIdOf(INVENTORY[2][0], ' oriya ')).toBe(
      'AFE-IN-FC-ZVY-OR-2025',
    );
  });
});

describe('overall scores', () => {
  const r = (csatAvg, itpAvg, npsScore) =>
    ({ csatAvg, itpAvg, npsScore }) as any;

  it('averages CSAT and ITP and turns the 0-10 ratings into NPS = % promoters - % detractors', () => {
    // Ratings 10 and 9 promoters, 8 passive, 3 detractor, 1 unanswered:
    // (2 - 1) / 4 = 25.00
    const rows = [
      r(5, 5, 10),
      r(4, 4, 9),
      r(4, 3, 8),
      r(2, null, 3),
      r(null, null, null),
    ];
    expect(overallScores(rows)).toEqual({
      csat: { value: 3.75, responses: 4 },
      itp: { value: 4, responses: 3 },
      nps: { value: 25, responses: 4 },
    });
    expect(overallScoresText(rows)).toBe(
      'CSAT 3.75 (4 answers), ITP 4.00 (3 answers), NPS 25.00 (4 answers)',
    );
  });

  it('NPS edges: 7 is passive, 6.5 is a detractor, all promoters is 100', () => {
    expect(overallScores([r(null, null, 7)]).nps.value).toBe(0);
    expect(overallScores([r(null, null, 6.5)]).nps.value).toBe(-100);
    expect(overallScores([r(null, null, 9), r(null, null, 10)]).nps.value).toBe(
      100,
    );
  });

  it('no answers', () => {
    expect(overallScoresText([r(null, null, null)])).toBe(
      'CSAT no answers, ITP no answers, NPS no answers',
    );
  });
});

describe('names and sessions', () => {
  it('maps module names in any language to the three tours', () => {
    expect(productNameOf('AWS डेटा सेंटर टूर: Cloud Computing की खोज')).toBe(
      'AWS Data Center Tour: Uncovering Cloud Computing',
    );
    expect(productNameOf('Robotics ఫుల్‌ఫిల్మెంట్  సెంటర్ టూర్ (Telugu)')).toBe(
      'Robotics Fulfillment Center Tour',
    );
    expect(productNameOf('Amazon Music: Beats ପଛର Careers (Odia)')).toBe(
      'Amazon Music: Careers Behind the Beats',
    );
    expect(productNameOf('Some New Tour (Bengali)')).toBe('Some New Tour');
  });

  it('language from the course name', () => {
    expect(languageOf('AFE-Career-Tours(Telugu)', 'English')).toBe('Telugu');
    expect(languageOf('AFE-Career-Tours', 'Hindi')).toBe('Hindi');
    expect(languageOf('AFE-Career-Tours', null)).toBe('');
  });

  it('session: latest login started at or before the finish', () => {
    const s = [
      { id: 'a', createdAt: new Date('2026-11-01T00:00:00Z') },
      { id: 'b', createdAt: new Date('2026-11-02T00:00:00Z') },
    ];
    expect(sessionAt(s, new Date('2026-11-02T00:00:00Z'))).toBe('b');
    expect(sessionAt(s, new Date('2026-11-01T12:00:00Z'))).toBe('a');
    expect(sessionAt(s, new Date('2026-10-31T00:00:00Z'))).toBe('');
    expect(sessionAt(undefined, new Date())).toBe('');
  });
});

describe('India time helpers', () => {
  it('day number and hour follow IST', () => {
    const lateEvening = new Date('2026-11-19T18:29:59Z'); // 23:59:59 IST, 19 Nov
    const midnight = new Date('2026-11-19T18:30:00Z'); // 00:00 IST, 20 Nov
    expect(istDayNumber(midnight) - istDayNumber(lateEvening)).toBe(1);
    expect(istHour(new Date('2026-11-20T03:30:00Z'))).toBe(9);
    expect(istDate(midnight)).toBe('2026-11-20');
  });

  it('istMidnight and wall clock', () => {
    expect(istMidnight('2026-11-20').toISOString()).toBe(
      '2026-11-19T18:30:00.000Z',
    );
    expect(() => istMidnight('2026-02-30')).toThrow();
    expect(() => istMidnight('20-11-2026')).toThrow();
    expect(istWallClock(new Date('2026-11-18T14:43:14Z')).toISOString()).toBe(
      '2026-11-18T20:13:14.000Z',
    );
  });
});
