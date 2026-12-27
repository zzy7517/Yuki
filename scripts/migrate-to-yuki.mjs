#!/usr/bin/env node
/**
 * The app's name, once, changed in the places that keep it on the machine.
 *
 * The name is not only read off screens: it is the data directory (`~/.yuki`), the store's file in
 * it (`yuki.sqlite`), the directory the remote program lands in on an SSH host (`~/.yuki-remote`),
 * and the bundle id. This moves the data that already exists to the new names, and rewrites the
 * paths the store keeps inside it — a project that is an agent's own home directory has the
 * directory's full path written down, and a rename would otherwise leave it pointing nowhere.
 *
 *   node scripts/migrate-to-yuki.mjs --dry-run   what it would move and rewrite
 *   node scripts/migrate-to-yuki.mjs             move and rewrite it
 *
 * Only a directory that is not there yet is taken as the new name: if both exist, nothing between
 * them is merged, because two stores with the same tables cannot be joined by moving files. Stop
 * the host before running this (it holds the store open), and run it on every machine that has
 * one. What it cannot reach is the remote directory on each SSH host: the next connection puts the
 * remote program there under the new name, and the old directory is left behind to delete by hand.
 * Known path fields and recent places follow the new directory, including an agent's home
 * on an SSH host: that path is that user's, not this computer's.
 */
import { DatabaseSync } from "node:sqlite";
import { existsSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";

const dryRun = process.argv.includes("--dry-run");
const home = homedir();

/** What carries the old name, and what it is called now. */
const moves = [
  {
    from: join(home, ".setsuna"),
    to: join(home, ".yuki"),
    what: "the data directory",
  },
  {
    from: join(home, ".setsuna-remote"),
    to: join(home, ".yuki-remote"),
    what: "the remote directory",
  },
  {
    from: join(home, ".yuki", "setsuna.sqlite"),
    to: join(home, ".yuki", "yuki.sqlite"),
    what: "the store",
  },
  {
    from: join(home, ".yuki", "setsuna.sqlite-wal"),
    to: join(home, ".yuki", "yuki.sqlite-wal"),
    what: "the store's log",
  },
  {
    from: join(home, ".yuki", "setsuna.sqlite-shm"),
    to: join(home, ".yuki", "yuki.sqlite-shm"),
    what: "the store's index",
  },
];

// The store may still use the pre-directory project and task schemas.
const pathColumns = [
  ["machine", "home"],
  ["project", "path"],
  ["directory", "path"],
  ["session", "cwd"],
  ["task", "worktree_path"],
  ["task_workspace", "path"],
  ["task_run", "workspace"],
  ["ssh_host", "identity_file"],
  ["skill", "source", "source_kind = 'folder'"],
  ["setting", "value", "key = 'places.recent'"],
];

function renamedPath(path) {
  return typeof path === "string"
    ? path.replaceAll(
        /(^|[\\/])\.setsuna(?=-remote(?:[\\/]|$)|[\\/]|$)/gu,
        "$1.yuki",
      )
    : path;
}

function recentPlaces(value) {
  const places = JSON.parse(value);
  if (!Array.isArray(places)) {
    return value;
  }
  let changed = false;
  for (const place of places) {
    if (typeof place?.path !== "string") {
      continue;
    }
    const path = renamedPath(place.path);
    if (path === place.path) {
      continue;
    }
    place.path = path;
    changed = true;
  }
  return changed ? JSON.stringify(places) : value;
}

/**
 * Where the store is read: after the moves it is under the new name; before them (a dry run moves
 * nothing) it is still under the old one, and a dry run that looked only at the new place would
 * say there was nothing to rewrite.
 */
function storeToRewrite() {
  const moved = join(home, ".yuki", "yuki.sqlite");
  const notMoved = join(home, ".setsuna", "setsuna.sqlite");
  return !existsSync(moved) && existsSync(notMoved) ? notMoved : moved;
}

/** Only rewrite known path fields. Messages and prompts can contain literal examples. */
function rewritePaths(store) {
  if (!existsSync(store)) {
    return 0;
  }
  const db = new DatabaseSync(store, { readOnly: dryRun });
  try {
    let cells = 0;
    if (!dryRun) {
      db.exec("BEGIN");
    }
    db.function("renamed_path", renamedPath);
    db.function("recent_places", recentPlaces);
    for (const [table, column, filter] of pathColumns) {
      const columns = db.prepare(`PRAGMA table_info("${table}")`).all();
      if (!columns.some((row) => row.name === column)) {
        continue;
      }
      const target = `"${table}"`;
      const field = `"${column}"`;
      const rewrite =
        table === "setting"
          ? `recent_places(${field})`
          : `renamed_path(${field})`;
      const condition = `${filter ? `${filter} AND ` : ""}${field} LIKE '%.setsuna%' AND ${rewrite} <> ${field}`;
      const found = Number(
        db
          .prepare(`SELECT count(*) AS n FROM ${target} WHERE ${condition}`)
          .get().n,
      );
      if (!found) {
        continue;
      }
      cells += found;
      console.log(
        `  ${table}.${column}: ${found} cell(s) name an old directory`,
      );
      if (!dryRun) {
        db.exec(
          `UPDATE ${target} SET ${field} = ${rewrite} WHERE ${condition}`,
        );
      }
    }
    if (!dryRun) {
      db.exec("COMMIT");
      const check = db.prepare("PRAGMA integrity_check").get();
      console.log(
        `  store after the rewrite: ${String(Object.values(check)[0])}`,
      );
    }
    return cells;
  } finally {
    db.close();
  }
}

let moved = 0;
let left = 0;
for (const one of moves) {
  if (!existsSync(one.from)) {
    continue;
  }
  if (existsSync(one.to)) {
    console.log(
      `kept ${one.to}: it is already there, and ${one.from} is not merged into it`,
    );
    left += 1;
    continue;
  }
  console.log(
    `${dryRun ? "would move" : "moving"} ${one.what}: ${one.from} -> ${one.to}`,
  );
  if (!dryRun) {
    try {
      renameSync(one.from, one.to);
    } catch (error) {
      console.log(
        `could not move it: ${error instanceof Error ? error.message : String(error)}`,
      );
      left += 1;
      continue;
    }
  }
  moved += 1;
}

console.log(
  `${dryRun ? "would rewrite" : "rewriting"} the paths the store keeps`,
);
let cells = 0;
try {
  cells = rewritePaths(storeToRewrite());
} catch (error) {
  // The host holds the store open while it runs, so this is the likeliest refusal there is.
  console.log(
    `could not rewrite the store, so the paths in it still name the old place: ${
      error instanceof Error ? error.message : String(error)
    }. Stop the host, then run this again.`,
  );
  left += 1;
}

console.log(
  moved === 0 && cells === 0 && left === 0
    ? "nothing carried the old name: this machine is already under the new one"
    : `${dryRun ? "would move" : "moved"} ${moved}, ${dryRun ? "would rewrite" : "rewrote"} ${cells} cell(s), left alone ${left}`,
);
if (left > 0) {
  process.exitCode = 1;
}
