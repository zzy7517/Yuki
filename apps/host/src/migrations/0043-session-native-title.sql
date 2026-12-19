-- A runtime may never report a title. Existing sessions keep their fallback.
ALTER TABLE session ADD COLUMN session_title TEXT;
ALTER TABLE session ADD COLUMN title_attempted INTEGER NOT NULL DEFAULT 0;
