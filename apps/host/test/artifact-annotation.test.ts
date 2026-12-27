import { parseArtifactAnchor } from "@yuki/client-contracts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { Artifacts } from "../src/artifacts";
import { artifactComments } from "../src/artifacts/comments";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";

const anchor = {
  selector: "#hero>button:nth-of-type(2)",
  tag: "button",
  excerpt: "Install",
  x: 0.25,
  y: 0.5,
};
const add = { anchor, body: "Try a smaller button" };
const entry = {
  kind: "html",
  title: "Preview",
  bytes: Buffer.from("<p>Hello</p>"),
  actor: { kind: "user", agentId: null },
} as const;
let store: Store;
let artifacts: Artifacts;
let root: string;
let id: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "yuki-annotation-"));
  const db = openDatabase(join(root, "host.db"));
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  store = new Store(db);
  artifacts = new Artifacts(store, { dir: join(root, "artifacts") });
  id = (await artifacts.write(entry)).artifact.id;
});
afterEach(() => {
  store.db.close();
  rmSync(root, { recursive: true, force: true });
});

it("keeps the authenticated owner's HTML anchors isolated by artifact, version and visitor origin", async () => {
  const other = (await artifacts.write(entry)).artifact.id;
  writeFileSync(
    join(artifacts.artifactDir(id), "visitors.json"),
    JSON.stringify([{ body: "pretend to be the owner" }]),
  );
  expect(artifactComments(store, id, 1)).toEqual([]);
  const owner = artifactComments(store, id, 1, add);
  expect(owner).toMatchObject([{ ...add, artifactId: id, version: 1 }]);
  expect(artifactComments(store, other, 1)).toEqual([]);
  await artifacts.write({
    ...entry,
    artifactId: id,
    bytes: Buffer.from("<p>Hello v2</p>"),
  });
  expect(artifactComments(store, id, 2)).toEqual([]);
  const area = { ...anchor, width: 0.25, height: 0.5 };
  expect(
    artifactComments(store, id, 2, { anchor: area, body: "More padding" }),
  ).toMatchObject([{ anchor: area, version: 2 }]);
  expect(artifactComments(store, id, 1)).toEqual(owner);
  expect(() => artifactComments(store, id, 3, add)).toThrow(/No such/u);
  const markdown = (await artifacts.write({ ...entry, kind: "markdown" }))
    .artifact.id;
  expect(() => artifactComments(store, markdown, 1, add)).toThrow(/No such/u);
  artifacts.softDelete(id);
  expect(() => artifactComments(store, id, 1)).toThrow(/No such/u);
  expect(() => artifactComments(store, id, 1, add)).toThrow(/No such/u);
  artifacts.restore(id);
  expect(artifactComments(store, id, 1)).toEqual(owner);
  store.run("DELETE FROM artifact WHERE id=?", id);
  expect(store.value("SELECT count(*) FROM artifact_comment")).toBe(0);
});

it("rejects malformed anchors and overlong feedback without recording incomplete comments", () => {
  expect(parseArtifactAnchor({ ...anchor, untrusted: "drop me" })).toEqual(
    anchor,
  );
  for (const bad of [
    { x: -1 },
    { x: NaN },
    { y: 1.01 },
    { y: Infinity },
    { width: 0.2 },
    { width: NaN, height: 1 },
    { width: 0, height: 1 },
    { width: 1, height: -1 },
    { selector: "" },
    { selector: "<script>" },
    { selector: "x".repeat(1025) },
    { tag: "img onload" },
    { excerpt: "a\nline" },
    { excerpt: "x".repeat(513) },
  ]) {
    expect(() =>
      artifactComments(store, id, 1, { ...add, anchor: { ...anchor, ...bad } }),
    ).toThrow(/visual anchor/u);
  }
  for (const body of ["", "  ", "abc\0", "a".repeat(4097)]) {
    expect(() => artifactComments(store, id, 1, { anchor, body })).toThrow(
      /feedback/u,
    );
  }
  expect(artifactComments(store, id, 1)).toEqual([]);
});

it("caps owner annotations per immutable version without evicting earlier feedback", () => {
  for (let i = 0; i < 100; i++) {
    artifactComments(store, id, 1, { anchor, body: String(i) });
  }
  expect(() => artifactComments(store, id, 1, add)).toThrow(/limit/u);
  expect(artifactComments(store, id, 1).map(({ body }) => body)).toEqual(
    Array.from({ length: 100 }, (_, i) => String(i)),
  );
});
