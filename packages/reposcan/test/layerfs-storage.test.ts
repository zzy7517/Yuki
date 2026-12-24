import {
  lstatSync,
  realpathSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { worktreeInventory } from "../src/cleanup";
import { layerStorage } from "../src/layerfs/storage";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "yuki-layer-storage-"));
  roots.push(root);
  const layer = join(root, ".layerfs");
  const home = join(layer, "runtime", "home");
  const host = join(home, "sandbox", "host");
  const daemon = join(host, "daemon", "tasks");
  const name = "layerfs-123abc-host";
  const store = join(home, "store", "tasks");
  const overlay = join(
    home,
    "machine",
    "linux-host",
    "run",
    name,
    "daemon",
    "tasks",
    "overlay",
  );
  const registry = join(host, "workspace");
  for (const dir of [daemon, store, overlay, registry]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(
    join(host, "record.json"),
    JSON.stringify({
      v: 1,
      layout: 4,
      name: "host",
      machine: "linux-host",
      runtime: "process",
    }),
  );
  writeFileSync(
    join(daemon, "record.json"),
    JSON.stringify({
      v: 1,
      name,
      platform: "linux",
      runtime: "process",
      store: "tasks",
    }),
  );
  const path = join(root, "task-354");
  const project = `p${"a".repeat(32)}`;
  const id = `w${"b".repeat(32)}`;
  writeFileSync(
    join(layer, "task-354.json"),
    JSON.stringify({
      id,
      project: `tasks/${project}`,
      branch: "yuki/task-354",
      ready: true,
      source: "repo",
      directory: "repo",
      sha: "abc",
    }),
  );
  const entry = {
    v: 1,
    path: join(realpathSync(root), "task-354"),
    project,
    branch: id,
    store: "tasks",
    caller: "yuki",
    namespace: 13,
  };
  const file = join(registry, `${"c".repeat(64)}.json`);
  writeFileSync(file, JSON.stringify(entry));
  return {
    root,
    path,
    shared: join(store, "store.sqlite"),
    overlay,
    file,
    entry,
    daemon,
  };
}

function database(path: string) {
  writeFileSync(path, "data");
  truncateSync(path, 1024 * 1024);
  return lstatSync(path).blocks * 512;
}

it("counts allocated blocks and journals once per database, excluding templates and unrelated files", async () => {
  const { root, shared, overlay } = fixture();
  const sharedBytes =
    database(shared) + database(shared + "-shm") + database(shared + "-wal");
  const bytes =
    database(join(overlay, "13.sqlite")) +
    database(join(overlay, "13.sqlite-journal")) +
    database(join(overlay, "14.sqlite"));
  database(join(overlay, "template.sqlite"));
  database(join(overlay, "notes"));
  expect(await layerStorage(root)).toEqual({
    sharedBytes,
    overlays: { count: 2, bytes },
  });
});

it("joins task, project and canonical path without needing a mount, including a measured zero", async () => {
  const { root, path, overlay, file, entry } = fixture();
  const databasePath = join(overlay, "13.sqlite");
  writeFileSync(databasePath, "");
  const scan = async () => {
    const inventory = await worktreeInventory(root, [
      path,
      join(root, "task-355"),
    ]);
    return inventory.layerOverlays;
  };
  expect(await scan()).toEqual({ [path]: 0 });
  const bytes = database(databasePath) + database(databasePath + "-wal");
  expect(await scan()).toEqual({ [path]: bytes });
  const alias = join(root, "alias");
  symlinkSync(root, alias, "dir");
  const aliased = join(alias, "task-354");
  const inventory = await worktreeInventory(alias, [aliased]);
  expect(inventory.layerOverlays).toEqual({ [aliased]: bytes });
  const duplicate = join(dirname(file), `${"d".repeat(64)}.json`);
  writeFileSync(duplicate, JSON.stringify(entry));
  expect(await scan()).toEqual({ [path]: null });
  rmSync(duplicate);
  for (const change of [
    { branch: "old" },
    { project: "other" },
    { path: "/other/task-354" },
    { namespace: "../store" },
  ]) {
    writeFileSync(file, JSON.stringify({ ...entry, ...change }));
    expect(await scan()).toEqual({ [path]: null });
  }
});

it("hides unavailable measurements and never follows links or untrusted daemon names", async () => {
  const { root, shared, path, overlay, daemon } = fixture();
  expect(await layerStorage(root)).toBeUndefined();
  const sharedBytes = database(shared);
  symlinkSync(shared, join(overlay, "13.sqlite"));
  expect(await layerStorage(root)).toEqual({ sharedBytes });
  const inventory = await worktreeInventory(root, [path]);
  expect(inventory.layerOverlays).toEqual({
    [path]: null,
  });
  rmSync(join(overlay, "13.sqlite"));
  writeFileSync(
    join(daemon, "record.json"),
    JSON.stringify({
      v: 1,
      platform: "linux",
      name: "../../other",
      store: "tasks",
      runtime: "process",
    }),
  );
  expect(await layerStorage(root)).toEqual({ sharedBytes });
  symlinkSync(shared, `${shared}-wal`);
  expect(await layerStorage(root)).toBeUndefined();
});
