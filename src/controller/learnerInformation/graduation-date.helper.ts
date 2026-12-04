export const MINIMUM_PASSED_OUT_GRADUATION_YEAR = 1990;

export type LearnerYearOfStudy = '1st' | '2nd' | '3rd' | '4th' | 'passed_out';

type GraduationDate = {
  yearOfStudy?: string;
  graduationMonth?: number;
  graduationYear?: number;
};

const YEAR_OFFSETS: Record<
  Exclude<LearnerYearOfStudy, 'passed_out'>,
  readonly [number, number]
> = {
  '1st': [0, 4],
  '2nd': [1, 4],
  '3rd': [1, 3],
  '4th': [1, 2],
};

/** Returns the graduation-year options for a learner's selected study year. */
export function getAllowedYears(
  yearOfStudy: LearnerYearOfStudy,
  now = new Date(),
): number[] {
  const currentYear = now.getFullYear();

  if (yearOfStudy === 'passed_out') {
    return Array.from(
      { length: currentYear - MINIMUM_PASSED_OUT_GRADUATION_YEAR + 1 },
      (_, index) => currentYear - index,
    );
  }

  const [startOffset, endOffset] = YEAR_OFFSETS[yearOfStudy];
  return Array.from(
    { length: endOffset - startOffset + 1 },
    (_, index) => currentYear + startOffset + index,
  );
}

/** Returns the learner-facing graduation-date error, if the date is invalid. */
export function validateGraduationDate(
  { yearOfStudy, graduationMonth, graduationYear }: GraduationDate,
  now = new Date(),
): string | undefined {
  if (
    !yearOfStudy ||
    graduationMonth == null ||
    graduationYear == null ||
    (yearOfStudy !== 'passed_out' &&
      !Object.prototype.hasOwnProperty.call(YEAR_OFFSETS, yearOfStudy))
  ) {
    return undefined;
  }

  const currentYear = now.getFullYear();

  if (yearOfStudy === 'passed_out') {
    if (graduationYear < MINIMUM_PASSED_OUT_GRADUATION_YEAR) {
      return `Graduation year cannot be before ${MINIMUM_PASSED_OUT_GRADUATION_YEAR}`;
    }

    if (graduationYear > currentYear) {
      return 'Future graduation dates are not allowed';
    }

    const currentMonth = now.getMonth() + 1;
    if (graduationYear === currentYear && graduationMonth > currentMonth) {
      return `For ${currentYear}, only months up to ${getMonthName(currentMonth)} are allowed`;
    }

    return undefined;
  }

  const allowedYears = getAllowedYears(yearOfStudy as LearnerYearOfStudy, now);
  if (!allowedYears.includes(graduationYear)) {
    return `For ${yearOfStudy} year students, graduation year must be between ${allowedYears[0]} and ${allowedYears[allowedYears.length - 1]}`;
  }

  return undefined;
}

function getMonthName(month: number): string {
  return new Date(2000, month - 1, 1).toLocaleString('en-US', {
    month: 'long',
  });
}
