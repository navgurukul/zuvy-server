-- Keep students' per-test results when an inline test case is edited or
-- deleted (zuvy_test_cases_submission).
--
--   std_in / expected_output: the input and expected output the test was
--     judged with (cut to 8 KB). An old result shows these instead of whatever
--     the test case holds today. NULL for uploaded (hidden) tests and for
--     results stored before this migration.
--   testcast_id: ON DELETE CASCADE -> ON DELETE SET NULL. Deleting a test case
--     (the question editor deletes and re-creates them on save) used to delete
--     every student's result for it; now the result stays with testcast_id
--     NULL.
--
-- Only adds nullable columns and changes one foreign-key rule; no rows are
-- changed. Apply BEFORE deploying the code that uses it. Safe to run more
-- than once.

ALTER TABLE "zuvy_test_cases_submission"
  ADD COLUMN IF NOT EXISTS "std_in" text;

ALTER TABLE "zuvy_test_cases_submission"
  ADD COLUMN IF NOT EXISTS "expected_output" text;

-- Replace the foreign key on testcast_id unless it already sets NULL on
-- delete. It is found by its column, not its name, so a database where the
-- constraint was named differently is handled too. Adding it re-checks the
-- existing rows, which blocks new submissions for that moment (seconds on a
-- large table): run it at a quiet time.
DO $$
DECLARE
  fk record;
  has_set_null boolean := false;
BEGIN
  FOR fk IN
    SELECT c.conname, c.confdeltype
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    WHERE c.conrelid = 'zuvy_test_cases_submission'::regclass
      AND c.contype = 'f'
      AND array_length(c.conkey, 1) = 1
      AND a.attname = 'testcast_id'
  LOOP
    IF fk.confdeltype = 'n' THEN
      has_set_null := true;
    ELSE
      EXECUTE format('ALTER TABLE "zuvy_test_cases_submission" DROP CONSTRAINT %I', fk.conname);
    END IF;
  END LOOP;
  IF NOT has_set_null THEN
    ALTER TABLE "zuvy_test_cases_submission"
      ADD CONSTRAINT "zuvy_test_cases_submission_testcast_id_zuvy_test_cases_id_fk"
      FOREIGN KEY ("testcast_id") REFERENCES "zuvy_test_cases"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
