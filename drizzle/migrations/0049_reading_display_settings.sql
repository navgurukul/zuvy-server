-- Per-user "Reading & display" accessibility preferences shown in the LMS
-- Reading & display drawer. One row per user; missing row means standard defaults:
--   font = 'standard' ('standard' | 'lexend' | 'atkinson_hyperlegible' | 'open_dyslexic')
--   text_size = 100 (percentage, 50..200)
--   line_spacing = 'standard' ('standard' | 'roomy' | 'extra')
--   wider_spacing = false
--   page_color = 'white' ('white' | 'cream' | 'soft_blue' | 'soft_green' | 'dim')
--   read_aloud = false
-- Safe to run more than once.

CREATE TABLE IF NOT EXISTS "zuvy_reading_display_settings" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" bigint NOT NULL
    REFERENCES "users" ("id") ON DELETE CASCADE,
  "font" varchar(40) DEFAULT 'standard' NOT NULL,
  "text_size" integer DEFAULT 100 NOT NULL,
  "line_spacing" varchar(20) DEFAULT 'standard' NOT NULL,
  "wider_spacing" boolean DEFAULT false NOT NULL,
  "page_color" varchar(20) DEFAULT 'white' NOT NULL,
  "read_aloud" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "zuvy_reading_display_settings_user_id_unique" UNIQUE ("user_id"),
  CONSTRAINT "zuvy_reading_display_settings_font_check"
    CHECK ("font" IN ('standard', 'lexend', 'atkinson_hyperlegible', 'open_dyslexic')),
  CONSTRAINT "zuvy_reading_display_settings_text_size_check"
    CHECK ("text_size" >= 50 AND "text_size" <= 200),
  CONSTRAINT "zuvy_reading_display_settings_line_spacing_check"
    CHECK ("line_spacing" IN ('standard', 'roomy', 'extra')),
  CONSTRAINT "zuvy_reading_display_settings_page_color_check"
    CHECK ("page_color" IN ('white', 'cream', 'soft_blue', 'soft_green', 'dim'))
);

