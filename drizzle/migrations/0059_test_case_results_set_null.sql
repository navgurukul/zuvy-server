-- Deleting an inline test case no longer deletes students' results for it:
-- zuvy_test_cases_submission.testcast_id changes from ON DELETE CASCADE to
-- ON DELETE SET NULL. (The question editor deletes and re-creates test cases
-- on save, which used to delete every student's result for them.)
--
-- STEP 2 of 2 (step 1 is 0051). Apply AFTER the code that came with this file
-- is deployed, never before. That code gives a result whose test case is gone
-- a stand-in test case; older code returns `testCases: null` for it, and the
-- frontend pages that read `testCases.inputs` fail on that. For the same
-- reason there is no going back to older code once this has run and a test
-- case was deleted since.
--
-- Done in three short steps, so the app is never blocked for long:
--   1. add the new key without re-checking the existing rows (instant);
--   2. check the existing rows (takes as long as reading the table, but blocks
--      neither reads nor writes);
--   3. drop the old key (instant), only if 1 and 2 succeeded.
-- Run it in autocommit mode (psql's default): inside one big transaction the
-- lock of step 1 would be held through step 2.
--
-- No row is changed. Safe to run more than once, also after a step failed, and
-- on a database where the key has another name (it is found by its column).
-- Table names are unqualified: run it with search_path set to the app's schema
-- (the last statement shows which schema it ran in).

-- Give up after 5 s if a table is busy, instead of making every request of
-- the app wait behind this statement. Just run the file again then.
SET lock_timeout = '5s';

-- 1. The new key, unless the column already has one that sets NULL.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.conrelid = 'zuvy_test_cases_submission'::regclass
      AND c.contype = 'f'
      AND array_length(c.conkey, 1) = 1
      AND a.attname = 'testcast_id'
      AND c.confdeltype = 'n'
  ) THEN
    ALTER TABLE "zuvy_test_cases_submission"
      ADD CONSTRAINT "zuvy_test_cases_submission_testcast_id_set_null_fk"
      FOREIGN KEY ("testcast_id") REFERENCES "zuvy_test_cases"("id")
      ON DELETE SET NULL ON UPDATE CASCADE NOT VALID;
  END IF;
END $$;

-- 2. Check the existing rows against it. (This fails only if the column had
--    no key before and some results point at a test case that is gone; set
--    testcast_id to NULL on those rows by hand, then run the file again.)
DO $$
DECLARE
  fk record;
BEGIN
  FOR fk IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.conrelid = 'zuvy_test_cases_submission'::regclass
      AND c.contype = 'f'
      AND array_length(c.conkey, 1) = 1
      AND a.attname = 'testcast_id'
      AND NOT c.convalidated
  LOOP
    EXECUTE format('ALTER TABLE "zuvy_test_cases_submission" VALIDATE CONSTRAINT %I', fk.conname);
  END LOOP;
END $$;

-- 3. Drop every other key on the column (the old CASCADE one), then give the
--    new key the name the ORM expects. Nothing is dropped unless the new key
--    is in place and checked: psql carries on after a failed statement, and
--    the column must never be left without a key.
DO $$
DECLARE
  fk record;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.conrelid = 'zuvy_test_cases_submission'::regclass
      AND c.contype = 'f'
      AND array_length(c.conkey, 1) = 1
      AND a.attname = 'testcast_id'
      AND c.confdeltype = 'n'
      AND c.convalidated
  ) THEN
    RAISE EXCEPTION 'The new key on testcast_id is not in place yet (a step above failed), so the old key was kept. Run this file again.';
  END IF;
  FOR fk IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.conrelid = 'zuvy_test_cases_submission'::regclass
      AND c.contype = 'f'
      AND array_length(c.conkey, 1) = 1
      AND a.attname = 'testcast_id'
      AND c.confdeltype <> 'n'
  LOOP
    EXECUTE format('ALTER TABLE "zuvy_test_cases_submission" DROP CONSTRAINT %I', fk.conname);
  END LOOP;
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'zuvy_test_cases_submission'::regclass
      AND conname = 'zuvy_test_cases_submission_testcast_id_set_null_fk'
  ) THEN
    ALTER TABLE "zuvy_test_cases_submission"
      RENAME CONSTRAINT "zuvy_test_cases_submission_testcast_id_set_null_fk"
      TO "zuvy_test_cases_submission_testcast_id_zuvy_test_cases_id_fk";
  END IF;
END $$;

RESET lock_timeout;

-- Check: exactly one row, with on_delete = SET NULL and validated = true.
-- `schema` is the schema of the table this file changed.
SELECT
  n.nspname AS schema,
  c.conname AS key_name,
  CASE c.confdeltype WHEN 'n' THEN 'SET NULL' WHEN 'c' THEN 'CASCADE' ELSE c.confdeltype::text END AS on_delete,
  c.convalidated AS validated
FROM pg_constraint c
JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
JOIN pg_class t ON t.oid = c.conrelid
JOIN pg_namespace n ON n.oid = t.relnamespace
WHERE c.conrelid = 'zuvy_test_cases_submission'::regclass
  AND c.contype = 'f'
  AND array_length(c.conkey, 1) = 1
  AND a.attname = 'testcast_id';
