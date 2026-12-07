// Errors of the uploaded-tests API. Each carries an HTTP status and a stable
// `errorCode` the frontend can switch on (docs/test-case-upload.md, "Error codes").

export type TestFileErrorCode =
  | 'INVALID_FILE_NAME'
  | 'BAD_COMPRESSION'
  | 'CHECKSUM_MISMATCH'
  | 'QUESTION_NOT_FOUND'
  | 'UPLOAD_NOT_FOUND'
  | 'FILE_NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'SIGNATURE_CHANGED'
  | 'UPLOAD_CLOSED'
  | 'FILE_TOO_LARGE'
  | 'UNSUPPORTED_ENCODING'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'NOT_UTF8'
  | 'INVALID_JSON'
  | 'WRONG_VALUE_COUNT'
  | 'BAD_VALUE'
  | 'IN_TOO_LARGE'
  | 'OUT_TOO_LARGE'
  | 'TOO_MANY_TESTS'
  | 'TOTAL_TOO_LARGE'
  | 'UNPAIRED_FILES'
  | 'DUPLICATE_NAME'
  | 'NO_TESTS'
  | 'INVALID_SIGNATURE'
  | 'SIGNATURE_MISMATCH'
  | 'INVALID_TEST_COUNT'
  | 'TEST_COUNT_MISMATCH'
  | 'UPLOAD_IN_PROGRESS'
  | 'NO_ACTIVE_TESTS'
  | 'TEST_NOT_FOUND'
  | 'TOO_FEW_TESTS';

const STATUS: Record<TestFileErrorCode, number> = {
  INVALID_FILE_NAME: 400,
  BAD_COMPRESSION: 400,
  CHECKSUM_MISMATCH: 400,
  QUESTION_NOT_FOUND: 404,
  UPLOAD_NOT_FOUND: 404,
  FILE_NOT_FOUND: 404,
  VERSION_CONFLICT: 409,
  SIGNATURE_CHANGED: 409,
  UPLOAD_CLOSED: 409,
  FILE_TOO_LARGE: 413,
  UNSUPPORTED_ENCODING: 415,
  UNSUPPORTED_MEDIA_TYPE: 415,
  NOT_UTF8: 422,
  INVALID_JSON: 422,
  WRONG_VALUE_COUNT: 422,
  BAD_VALUE: 422,
  IN_TOO_LARGE: 422,
  OUT_TOO_LARGE: 422,
  TOO_MANY_TESTS: 422,
  TOTAL_TOO_LARGE: 422,
  UNPAIRED_FILES: 422,
  DUPLICATE_NAME: 422,
  NO_TESTS: 422,
  // The declared parameters/types are not valid (names, unsupported types).
  INVALID_SIGNATURE: 422,
  // The declared parameters differ from the question's inline tests.
  SIGNATURE_MISMATCH: 409,
  INVALID_TEST_COUNT: 422,
  // At commit: the number of tests differs from the number declared.
  TEST_COUNT_MISMATCH: 422,
  // Another upload session is open for the question (one at a time).
  UPLOAD_IN_PROGRESS: 409,
  // The question has no published uploaded tests.
  NO_ACTIVE_TESTS: 404,
  TEST_NOT_FOUND: 404,
  // The change would leave fewer tests than the minimum.
  TOO_FEW_TESTS: 422,
};

export class TestFileError extends Error {
  readonly status: number;

  constructor(
    readonly errorCode: TestFileErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'TestFileError';
    this.status = STATUS[errorCode];
  }
}

/** The JSON body for an error: the app's usual envelope plus errorCode/details. */
export function errorBody(err: TestFileError) {
  return {
    message: err.message,
    code: err.status,
    isSuccess: false,
    errorCode: err.errorCode,
    ...(err.details ? { details: err.details } : {}),
  };
}
