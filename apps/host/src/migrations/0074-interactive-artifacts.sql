-- Empty manifest means a legacy single entry, whose metadata stays on artifact_version.
ALTER TABLE artifact_version ADD COLUMN files TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(files));
ALTER TABLE artifact_version ADD COLUMN capabilities TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(capabilities));

CREATE TABLE artifact_asset (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX artifact_asset_owner ON artifact_asset (artifact_id, created_at);

-- Owner comments only. LAN submissions never enter the host database.
CREATE TABLE artifact_comment (
  id TEXT PRIMARY KEY,
  artifact_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  anchor TEXT NOT NULL CHECK (json_valid(anchor)),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (artifact_id, version) REFERENCES artifact_version(artifact_id, version) ON DELETE CASCADE
);
CREATE INDEX artifact_comment_version ON artifact_comment (artifact_id, version, created_at);
