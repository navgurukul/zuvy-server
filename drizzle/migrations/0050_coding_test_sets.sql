-- Big test cases for coding questions (docs/test-case-upload.md).
-- Admins upload each test file (.in/.out) into an upload session; a commit
-- publishes the session as a new, never-edited version of the question's
-- uploaded tests. The files themselves live in S3 under
-- coding-tests/blobs/<sha256>.gz; these tables hold metadata only.
--
--   zuvy_coding_test_uploads: one row per upload session (expires after 24 h);
--     signature = the parameter names/types and output type the admin
--     declared, test_count = how many tests the admin said they will upload
--   zuvy_coding_test_sets:    one row per published version, never updated
--   zuvy_coding_questions.active_test_set_id: the version Submit judges
--   zuvy_test_cases_submission.test_set_id / test_name: per-test results of
--     uploaded tests (testcast_id stays NULL for them)
--
-- Only adds tables and nullable columns; existing rows and queries are
-- unaffected. Apply BEFORE deploying the code that uses it. Safe to run more
-- than once.

CREATE TABLE IF NOT EXISTS "zuvy_coding_test_sets" (
  "id" serial PRIMARY KEY NOT NULL,
  "question_id" integer NOT NULL REFERENCES "zuvy_coding_questions"("id") ON DELETE CASCADE,
  "version" integer NOT NULL,
  "tests" jsonb NOT NULL,
  "test_count" integer NOT NULL,
  "total_bytes" bigint NOT NULL,
  "signature" jsonb NOT NULL,
  "numeric_hints" jsonb,
  "upload_id" uuid NOT NULL,
  "created_by" bigint NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "zuvy_coding_test_sets_question_version_unique" UNIQUE ("question_id", "version"),
  CONSTRAINT "zuvy_coding_test_sets_upload_unique" UNIQUE ("upload_id"),
  CONSTRAINT "zuvy_coding_test_sets_version_check" CHECK ("version" > 0),
  CONSTRAINT "zuvy_coding_test_sets_count_check" CHECK ("test_count" > 0)
);

CREATE TABLE IF NOT EXISTS "zuvy_coding_test_uploads" (
  "id" uuid PRIMARY KEY NOT NULL,
  "question_id" integer NOT NULL REFERENCES "zuvy_coding_questions"("id") ON DELETE CASCADE,
  "base_version" integer,
  "signature" jsonb NOT NULL,
  "test_count" integer NOT NULL,
  "files" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "status" varchar(10) DEFAULT 'open' NOT NULL,
  "committed_test_set_id" integer REFERENCES "zuvy_coding_test_sets"("id") ON DELETE SET NULL,
  "created_by" bigint NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "zuvy_coding_test_uploads_status_check" CHECK ("status" IN ('open', 'committed')),
  CONSTRAINT "zuvy_coding_test_uploads_count_check" CHECK ("test_count" > 0)
);

-- The daily cleanup deletes open sessions past their expiry.
CREATE INDEX IF NOT EXISTS "zuvy_coding_test_uploads_expires_idx"
  ON "zuvy_coding_test_uploads" ("expires_at") WHERE "status" = 'open';

ALTER TABLE "zuvy_coding_questions"
  ADD COLUMN IF NOT EXISTS "active_test_set_id" integer
  REFERENCES "zuvy_coding_test_sets"("id") ON DELETE SET NULL;

ALTER TABLE "zuvy_test_cases_submission"
  ADD COLUMN IF NOT EXISTS "test_set_id" integer
  REFERENCES "zuvy_coding_test_sets"("id") ON DELETE SET NULL;

ALTER TABLE "zuvy_test_cases_submission"
  ADD COLUMN IF NOT EXISTS "test_name" varchar(64);
