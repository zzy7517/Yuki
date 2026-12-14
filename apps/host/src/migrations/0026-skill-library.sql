-- The host's library of skills. A skill is a folder with a `SKILL.md`, kept once at
-- `<data dir>/skills/<id>/`; the row says what it is called, where it came from and which agents
-- it is ticked for. Where it is placed is not kept: that is read from the disk each time a view
-- of the library is made.

CREATE TABLE skill (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,            -- the folder name in an agent's skills folder
  description TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('folder','git')),
  source TEXT NOT NULL,                 -- the folder's path, or the git address as it is fetched
  ref TEXT,                             -- git: the ref; NULL is the repository's head
  sub_path TEXT,                        -- git: the skill's folder in the repository; NULL is the top
  commit_id TEXT,                       -- git: the head it was fetched at (`commit` is SQL's own word)
  hash TEXT NOT NULL,                   -- the files as added or last updated
  frontmatter TEXT NOT NULL CHECK (frontmatter IN ('ok','unreadable')),
  agents TEXT NOT NULL,                 -- JSON array of agent ids
  update_state TEXT,                    -- git: current | available | gone | failed; NULL until asked
  update_note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE skill_kept (              -- the user chose to leave what stands there
  skill_id TEXT NOT NULL,
  place TEXT NOT NULL,                  -- the `where` key
  PRIMARY KEY (skill_id, place)
);

CREATE TABLE project_skill (
  project_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, skill_id)
);
