-- Persist host-injected context source inventory and cached runtime context breakdown snapshots per session.
ALTER TABLE session ADD COLUMN context_sources_json TEXT;
ALTER TABLE session ADD COLUMN context_breakdown_json TEXT;
ALTER TABLE session ADD COLUMN context_breakdown_at INTEGER;
