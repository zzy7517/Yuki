-- A link survives checkout replacement but has no delivery authority.
CREATE TABLE task_pull_request (
  id INTEGER PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  UNIQUE(task_id, url)
);
