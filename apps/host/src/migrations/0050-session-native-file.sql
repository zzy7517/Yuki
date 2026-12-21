-- Remember the runtime-verified native session file path and verification time
-- so on-demand session location works after idle release or host restart
-- without waking the runtime CLI.
ALTER TABLE session ADD COLUMN native_session_file TEXT;
ALTER TABLE session ADD COLUMN native_file_verified_at INTEGER;
