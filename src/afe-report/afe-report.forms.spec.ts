import { AFE_FORMS } from './__fixtures__/afe-forms.fixture';
import {
  FormQuestion,
  detectFeedbackQuestions,
  detectSignupQuestions,
  feedbackText,
  gradeAnswer,
  interestScoreAnswer,
  looksLikeEmail,
  npsScoreOf,
  recommendScoreOf,
  roleAnswer,
  roleOf,
  schoolTypeAnswer,
  starRatingAnswer,
  studentCountOf,
} from './afe-report.forms';

const LANGUAGES = Object.keys(AFE_FORMS);
const byId = (questions: FormQuestion[], id: number) =>
  questions.find((q) => q.id === id);
const keyOf = (q: FormQuestion, predicate: (text: string) => boolean) =>
  Number(Object.entries(q.options).find(([, v]) => predicate(v))[0]);

describe('AFE forms: question detection on the real production forms', () => {
  it('covers all eight course languages', () => {
    expect(LANGUAGES.sort()).toEqual(
      [
        'English',
        'Gujarati',
        'Hindi',
        'Kannada',
        'Marathi',
        'Odia',
        'Tamil',
        'Telugu',
      ].sort(),
    );
  });

  it.each(LANGUAGES)(
    '%s sign-up form: finds all six questions, each once',
    (lang) => {
      const { signup } = AFE_FORMS[lang];
      const ids = detectSignupQuestions(signup);
      const found = [
        ids.role,
        ids.name,
        ids.email,
        ids.grade,
        ids.schoolType,
        ids.studentCount,
      ];
      expect(found.every((id) => typeof id === 'number')).toBe(true);
      expect(new Set(found).size).toBe(6);
      // Spot-check by type: grade is the checkbox question, the rest by content.
      expect(byId(signup, ids.grade).typeId).toBe(2);
      expect(Object.values(byId(signup, ids.schoolType).options)).toContain(
        'KGBV',
      );
      expect(byId(signup, ids.email).question).toMatch(/e-?mail/i);
      expect(byId(signup, ids.studentCount).typeId).toBe(3);
      expect(byId(signup, ids.name).typeId).toBe(3);
    },
  );

  it('works whichever order the questions are in', () => {
    // English asks "teacher or student" first; Gujarati asks "how many students" first.
    const en = detectSignupQuestions(AFE_FORMS.English.signup);
    const gu = detectSignupQuestions(AFE_FORMS.Gujarati.signup);
    expect(AFE_FORMS.English.signup[0].id).toBe(en.role);
    expect(AFE_FORMS.English.signup[5].id).toBe(en.studentCount);
    expect(AFE_FORMS.Gujarati.signup[0].id).toBe(gu.studentCount);
    expect(AFE_FORMS.Gujarati.signup[1].id).toBe(gu.role);
  });

  it.each(LANGUAGES)(
    '%s feedback form: interest, rating, recommend and both free-text questions',
    (lang) => {
      const { feedback } = AFE_FORMS[lang];
      const ids = detectFeedbackQuestions(feedback);
      // Q1 interest (faces), Q5 stars, Q6 recommend 0-10, Q3 favourite part,
      // Q4 suggestions.
      expect(ids.interest).toBe(feedback[0].id);
      expect(ids.rating).toBe(feedback[4].id);
      expect(ids.recommend).toBe(feedback[5].id);
      expect(ids.bestPart).toBe(feedback[2].id);
      expect(ids.improvements).toBe(feedback[3].id);
    },
  );
});

describe('AFE forms: reading answers', () => {
  it.each(LANGUAGES)(
    '%s: teacher and student options are told apart',
    (lang) => {
      const { signup } = AFE_FORMS[lang];
      const roleQ = byId(signup, detectSignupQuestions(signup).role);
      const roles = Object.values(roleQ.options).map(roleOf);
      expect(roles.sort()).toEqual(['student', 'teacher']);
    },
  );

  it('role follows the option text, not its position (option 1 is Teacher in English, Student in Hindi)', () => {
    const en = AFE_FORMS.English.signup;
    const hi = AFE_FORMS.Hindi.signup;
    const enRole = byId(en, detectSignupQuestions(en).role);
    const hiRole = byId(hi, detectSignupQuestions(hi).role);
    expect(roleAnswer(enRole, { chosenOptions: [1], answer: null })).toBe(
      'teacher',
    );
    expect(roleAnswer(hiRole, { chosenOptions: [1], answer: null })).toBe(
      'student',
    );
    expect(roleAnswer(enRole, { chosenOptions: [3], answer: null })).toBeNull(); // option no longer exists
    expect(roleAnswer(enRole, undefined)).toBeNull();
  });

  it.each(LANGUAGES)('%s: grade options map to 5..10+', (lang) => {
    const { signup } = AFE_FORMS[lang];
    const gradeQ = byId(signup, detectSignupQuestions(signup).grade);
    expect(gradeAnswer(gradeQ, { chosenOptions: [4], answer: null })).toBe('8');
    expect(gradeAnswer(gradeQ, { chosenOptions: [7], answer: null })).toBe(
      '10+',
    );
    expect(gradeAnswer(gradeQ, { chosenOptions: [3, 2], answer: null })).toBe(
      '6, 7',
    );
    expect(gradeAnswer(gradeQ, { chosenOptions: [], answer: null })).toBe('');
  });

  it.each(LANGUAGES)('%s: school type comes out in English', (lang) => {
    const { signup } = AFE_FORMS[lang];
    const q = byId(signup, detectSignupQuestions(signup).schoolType);
    expect(schoolTypeAnswer(q, { chosenOptions: [6], answer: null })).toBe(
      'KGBV',
    );
    expect(schoolTypeAnswer(q, { chosenOptions: [1], answer: null })).toBe(
      'Government School',
    );
    expect(schoolTypeAnswer(q, { chosenOptions: [4], answer: null })).toBe(
      'Central Government School (KV/JNV)',
    );
    expect(schoolTypeAnswer(q, { chosenOptions: [], answer: null })).toBe('');
  });

  it('school type falls back to the option text on a non-standard question', () => {
    const q: FormQuestion = {
      id: 1,
      typeId: 1,
      question: 'School',
      options: { '1': ' Govt  ', '2': 'KGBV' },
    };
    expect(schoolTypeAnswer(q, { chosenOptions: [1], answer: null })).toBe(
      'Govt',
    );
  });

  it('student count: first number, else 1; 0 and absurd numbers count as 1', () => {
    expect(studentCountOf('1')).toBe(1);
    expect(studentCountOf('45')).toBe(45);
    expect(studentCountOf('2 students')).toBe(2);
    expect(studentCountOf('1\n')).toBe(1);
    expect(studentCountOf('0')).toBe(1);
    expect(studentCountOf('Good')).toBe(1);
    expect(studentCountOf(null)).toBe(1);
    expect(studentCountOf('500')).toBe(500);
    expect(studentCountOf('1000000')).toBe(1);
  });

  it.each(LANGUAGES)(
    '%s: star rating counts the stars (option 1 is 5 stars)',
    (lang) => {
      const { feedback } = AFE_FORMS[lang];
      const q = byId(feedback, detectFeedbackQuestions(feedback).rating);
      const fiveStarKey = keyOf(q, (v) => (v.match(/⭐/gu) ?? []).length === 5);
      expect(
        starRatingAnswer(q, { chosenOptions: [fiveStarKey], answer: null }),
      ).toBe(5);
      expect(starRatingAnswer(q, { chosenOptions: [1], answer: null })).toBe(5);
      expect(starRatingAnswer(q, { chosenOptions: [2], answer: null })).toBe(4);
      expect(starRatingAnswer(q, { chosenOptions: [5], answer: null })).toBe(1);
      expect(
        starRatingAnswer(q, { chosenOptions: [], answer: null }),
      ).toBeNull();
    },
  );

  it('recommend score: 0-10 only', () => {
    expect(recommendScoreOf('8')).toBe(8);
    expect(recommendScoreOf('10/10')).toBe(10);
    expect(recommendScoreOf('0')).toBe(0);
    expect(recommendScoreOf('23')).toBeNull();
    expect(recommendScoreOf('1000000000')).toBeNull();
    expect(recommendScoreOf('N/A')).toBeNull();
    expect(recommendScoreOf(null)).toBeNull();
  });

  it.each(LANGUAGES)(
    '%s: interest (itp) is 5 for "A lot" down to 1 for "Not at all"',
    (lang) => {
      const { feedback } = AFE_FORMS[lang];
      const q = byId(feedback, detectFeedbackQuestions(feedback).interest);
      const scores = [1, 2, 3, 4, 5].map((k) =>
        interestScoreAnswer(q, { chosenOptions: [k], answer: null }),
      );
      expect(scores).toEqual([5, 4, 3, 2, 1]);
      expect(
        interestScoreAnswer(q, { chosenOptions: [], answer: null }),
      ).toBeNull();
      expect(interestScoreAnswer(undefined, undefined)).toBeNull();
    },
  );

  it('interest follows the face, not the position, and falls back to order without faces', () => {
    const reordered: FormQuestion = {
      id: 1,
      typeId: 1,
      question: 'Interest',
      options: { '1': '😞 Not at all', '2': '😀 A lot' },
    };
    expect(
      interestScoreAnswer(reordered, { chosenOptions: [1], answer: null }),
    ).toBe(1);
    expect(
      interestScoreAnswer(reordered, { chosenOptions: [2], answer: null }),
    ).toBe(5);
    const plain: FormQuestion = {
      id: 2,
      typeId: 1,
      question: 'Interest',
      options: {
        '1': 'A lot',
        '2': 'b',
        '3': 'c',
        '4': 'd',
        '5': 'Not at all',
      },
    };
    expect(
      interestScoreAnswer(plain, { chosenOptions: [2], answer: null }),
    ).toBe(4);
  });

  it('nps: promoters 100, passives 0, detractors -100', () => {
    expect(npsScoreOf(10)).toBe(100);
    expect(npsScoreOf(9)).toBe(100);
    expect(npsScoreOf(8.5)).toBe(0);
    expect(npsScoreOf(7)).toBe(0);
    expect(npsScoreOf(6)).toBe(-100);
    expect(npsScoreOf(0)).toBe(-100);
    expect(npsScoreOf(null)).toBeNull();
  });

  it('feedback text and email helpers', () => {
    expect(feedbackText('Robots', 'More videos')).toBe(
      'Favourite part: Robots | Suggestions: More videos',
    );
    expect(feedbackText('', 'More videos')).toBe('Suggestions: More videos');
    expect(feedbackText('', '')).toBe('');
    expect(looksLikeEmail('a@b.org')).toBe(true);
    expect(looksLikeEmail('not an email')).toBe(false);
  });
});
