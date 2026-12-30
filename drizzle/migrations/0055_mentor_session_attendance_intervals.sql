-- ============================================
-- Participant-wise attendance for mentor bookings.
-- One row per join -> leave interval, written from Zoom
-- meeting.participant_joined / meeting.participant_left webhooks
-- (MentorParticipantAttendanceService).
--
-- A separate table from zuvy_mentor_session_attendance (0049), which holds one
-- row per booking from the Zoom participant report. Do not rename either.
--
-- joined_at is NULL only while a leave event has arrived before its join
-- (Zoom can deliver them out of order); the join fills it in.
-- left_at is NULL while the participant is still in the meeting.
--
-- Safe to run more than once.
-- ============================================

CREATE TABLE IF NOT EXISTS "zuvy_mentor_session_attendance_intervals" (
  "id" serial PRIMARY KEY NOT NULL,
  "booking_id" integer NOT NULL
    REFERENCES "zuvy_mentor_slot_booking" ("id") ON DELETE CASCADE,
  -- MENTOR | STUDENT | UNMATCHED
  "participant_role" varchar(16) NOT NULL,
  "zoom_participant_key" text NOT NULL,
  "joined_at" timestamp with time zone,
  "left_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now(),
  CONSTRAINT "uniq_mentor_attendance_interval"
    UNIQUE ("booking_id", "zoom_participant_key", "joined_at")
);

-- Databases that ran an earlier version of this migration have joined_at
-- NOT NULL, which rejects a leave stored before its join.
ALTER TABLE "zuvy_mentor_session_attendance_intervals"
  ALTER COLUMN "joined_at" DROP NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_mentor_attendance_booking_role"
  ON "zuvy_mentor_session_attendance_intervals" ("booking_id", "participant_role");

-- To undo:
-- DROP TABLE IF EXISTS "zuvy_mentor_session_attendance_intervals";
