-- The student's own registered Zoom link for a mentor booking. Mentorship
-- meetings keep Zoom registration on (so Zoom reports each person's email),
-- and the student is registered when they book, so their link opens the
-- meeting under their name with no registration form.
-- Run before deploying the code that reads it. Safe to run more than once.

ALTER TABLE "zuvy_mentor_slot_booking"
  ADD COLUMN IF NOT EXISTS "student_join_url" text;

-- To undo:
-- ALTER TABLE "main"."zuvy_mentor_slot_booking" DROP COLUMN IF EXISTS "student_join_url";
