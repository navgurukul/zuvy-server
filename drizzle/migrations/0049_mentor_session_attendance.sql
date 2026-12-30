-- Mentor session attendance, taken from Zoom's participant report after each
-- mentor session ends (MentorAttendanceJob). One row per booking.
--   status:  PENDING (report not available yet, the job retries)
--            RECORDED
--            UNAVAILABLE (the job gave up; the booking is left as it was)
--   outcome: BOTH_JOINED | STUDENT_NO_SHOW | MENTOR_NO_SHOW | NOBODY_JOINED
--   credit_refunded: the booking no longer uses one of the student's credits
--            (mentor no-show or nobody joined); the credit/cooldown recount
--            skips it.
-- A separate table, not new columns on zuvy_mentor_slot_booking, so reading
-- bookings doesn't depend on this migration.
-- Must be applied BEFORE deploying the code that uses it: cancelling a
-- booking (credit recount) and completing a session both read this table.
-- Safe to run more than once.

-- Databases that ran an earlier version of this migration have the table as
-- zuvy_mentor_booking_attendance: rename it (keeping its rows) instead of
-- creating an empty one.
DO $$
BEGIN
  IF to_regclass('zuvy_mentor_booking_attendance') IS NOT NULL
     AND to_regclass('zuvy_mentor_session_attendance') IS NULL THEN
    ALTER TABLE "zuvy_mentor_booking_attendance"
      RENAME TO "zuvy_mentor_session_attendance";
    ALTER TABLE "zuvy_mentor_session_attendance"
      RENAME CONSTRAINT "uniq_mentor_booking_attendance_booking"
      TO "uniq_mentor_session_attendance_booking";
  END IF;
END $$;

-- Postgres keeps the old names on the primary key, foreign key and id
-- sequence after a table rename; give them the new names too. Only when they
-- belong to the renamed table: a database that has both tables (the old one
-- kept alongside the new) keeps the old table's names, so this can re-run.
DO $$
BEGIN
  IF to_regclass('zuvy_mentor_session_attendance') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_constraint
             WHERE conname = 'zuvy_mentor_booking_attendance_pkey'
               AND conrelid = to_regclass('zuvy_mentor_session_attendance')) THEN
    ALTER TABLE "zuvy_mentor_session_attendance"
      RENAME CONSTRAINT "zuvy_mentor_booking_attendance_pkey"
      TO "zuvy_mentor_session_attendance_pkey";
  END IF;
  IF to_regclass('zuvy_mentor_session_attendance') IS NOT NULL
     AND EXISTS (SELECT 1 FROM pg_constraint
             WHERE conname = 'zuvy_mentor_booking_attendance_mentor_booking_id_fkey'
               AND conrelid = to_regclass('zuvy_mentor_session_attendance')) THEN
    ALTER TABLE "zuvy_mentor_session_attendance"
      RENAME CONSTRAINT "zuvy_mentor_booking_attendance_mentor_booking_id_fkey"
      TO "zuvy_mentor_session_attendance_mentor_booking_id_fkey";
  END IF;
  IF to_regclass('zuvy_mentor_booking_attendance_id_seq') IS NOT NULL
     AND to_regclass('zuvy_mentor_session_attendance_id_seq') IS NULL
     AND to_regclass('zuvy_mentor_booking_attendance') IS NULL THEN
    ALTER SEQUENCE "zuvy_mentor_booking_attendance_id_seq"
      RENAME TO "zuvy_mentor_session_attendance_id_seq";
  END IF;
END $$;

 -- Fresh databases (and ones that never ran an earlier version) have neither
-- table: create it. 0047 used to do this and was folded in here, so it runs
-- after the rename and never strands rows under the old name.
CREATE TABLE IF NOT EXISTS "zuvy_mentor_session_attendance" (
  "id" serial PRIMARY KEY NOT NULL,
  "mentor_booking_id" integer NOT NULL
    REFERENCES "zuvy_mentor_slot_booking" ("id") ON DELETE CASCADE,
  "status" varchar(20) DEFAULT 'PENDING' NOT NULL,
  "outcome" varchar(30),
  "mentor_attended_seconds" integer,
  "student_attended_seconds" integer,
  "credit_refunded" boolean DEFAULT false NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "last_error" text,
  "checked_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  -- Also serves as the index the credit recount uses to look up a booking.
  CONSTRAINT "uniq_mentor_session_attendance_booking" UNIQUE ("mentor_booking_id")
);
