-- Students' per-test results keep what they were judged with
-- (zuvy_test_cases_submission).
--
--   std_in / expected_output: the input and expected output an inline test
--     was judged with (cut to 8 KB). An old result shows these instead of
--     whatever the test case holds today. NULL for uploaded (hidden) tests and
--     for results stored before this migration.
--
-- STEP 1 of 2. Apply BEFORE deploying the code, after 0050: the code reads and
-- writes these columns, and Submit and the submission history fail without
-- them. Step 2 (0059) changes what happens to results when a test case is
-- deleted; apply that one AFTER the deploy.
--
-- Only adds nullable columns: instant, and no row is changed. Safe to run more
-- than once. Table names are unqualified: run it with search_path set to the
-- app's schema and nothing else (SET search_path TO main;). The last statement
-- shows which schema it ran in.

-- Give up after 5 s if the table is busy, instead of making every request of
-- the app wait behind this statement. Just run the file again then.
SET lock_timeout = '5s';

ALTER TABLE "zuvy_test_cases_submission"
  ADD COLUMN IF NOT EXISTS "std_in" text,
  ADD COLUMN IF NOT EXISTS "expected_output" text;

RESET lock_timeout;

-- Check: ready_for_new_code must be true before the new code is deployed. It
-- covers what 0050 and this file add, and nothing else in the release.
-- `schema` is the schema of the table this file changed; it must be the app's.
SELECT
  (
    SELECT n.nspname
    FROM pg_class t
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE t.oid = to_regclass('zuvy_test_cases_submission')
  ) AS schema,
  (
    SELECT count(*)
    FROM pg_attribute a
    WHERE NOT a.attisdropped
      AND (a.attrelid, a.attname) IN (
        (to_regclass('zuvy_coding_questions')::oid, 'active_test_set_id'),
        (to_regclass('zuvy_coding_test_uploads')::oid, 'test_count'),
        (to_regclass('zuvy_test_cases_submission')::oid, 'test_set_id'),
        (to_regclass('zuvy_test_cases_submission')::oid, 'test_name'),
        (to_regclass('zuvy_test_cases_submission')::oid, 'std_in'),
        (to_regclass('zuvy_test_cases_submission')::oid, 'expected_output')
      )
  ) = 6
  AND (
    -- The four tables exist, in one schema. (With another schema first in
    -- search_path, 0050 would have created the new tables there.)
    SELECT count(*) = 4 AND count(DISTINCT t.relnamespace) = 1
    FROM pg_class t
    WHERE t.oid IN (
      to_regclass('zuvy_coding_questions'),
      to_regclass('zuvy_test_cases_submission'),
      to_regclass('zuvy_coding_test_sets'),
      to_regclass('zuvy_coding_test_uploads')
    )
  ) AS ready_for_new_code;
