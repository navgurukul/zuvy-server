-- Course setting "view mentorship" (PATCH bootcamp settings: viewMentorship).
-- Was only added by hand before (drizzle/0002_tired_quasimodo.sql), so new
-- databases never got the column and reading course settings failed.
-- Safe to run more than once.

ALTER TABLE "zuvy_bootcamp_type"
  ADD COLUMN IF NOT EXISTS "view_mentorship" boolean DEFAULT false NOT NULL;

-- To undo:
-- ALTER TABLE "zuvy_bootcamp_type" DROP COLUMN IF EXISTS "view_mentorship";
