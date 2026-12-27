import type { ArtifactDbRequest } from "@yuki/client-contracts";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createContext, runInContext } from "node:vm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Artifacts } from "../src/artifacts";
import { artifactData } from "../src/artifacts/db";
import { artifactRuntime } from "../src/artifacts/runtime";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store } from "@yuki/host-core/store";

const entry = {
  title: "Demo",
  kind: "html",
  actor: { kind: "user", agentId: null },
  bytes: Buffer.from("<p>OK</p>"),
} as const;
let root: string;
let host: Store;
let store: Artifacts;
let id: string;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "yuki-document-store-"));
  host = new Store(openDatabase(join(root, "host.db")));
  applyMigrations(
    host.db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  store = new Artifacts(host, { dir: join(root, "artifacts") });
  id = (await store.write(entry)).artifact.id;
});
afterEach(() => {
  host.db.close();
  rmSync(root, { recursive: true, force: true });
});
function data(request: ArtifactDbRequest) {
  return artifactData(store, id, request);
}
const doc = {
  action: "set",
  path: "jobs/a",
  data: { rank: 2, info: { name: "A" }, tags: ["sky"], published: false },
} as const;
it("persists one database per artifact across versions and requires live records", async () => {
  const file = join(store.artifactDir(id), "data.db");
  expect(await data({ action: "stats" })).toEqual({
    revision: 0,
    bytes: 0,
    count: 0,
  });
  expect(existsSync(file)).toBe(false);
  await data(doc);
  expect(existsSync(file)).toBe(true);
  await store.write({ ...entry, artifactId: id, bytes: Buffer.from("v2") });
  expect(
    (await data({ action: "get", path: "jobs/a" })).documents?.[0]?.data,
  ).toEqual(doc.data);
  const other = (await store.write(entry)).artifact;
  expect(
    (await artifactData(store, other.id, { action: "list" })).documents,
  ).toEqual([]);
  store.softDelete(id);
  await expect(data({ action: "clear" })).rejects.toThrow("Missing");
});
it("checks paths, quota and patches, rolls back invalid batches and rejects stale revisions", async () => {
  for (const path of [
    "",
    "jobs",
    "../outside",
    "a//b",
    "x/../../meta",
    String.raw`jobs/a\b`,
  ]) {
    await expect(data({ ...doc, path })).rejects.toThrow();
  }
  await expect(
    data({ ...doc, data: { large: "x".repeat(256 * 1024) } }),
  ).rejects.toThrow("256 KiB");
  await expect(
    data({
      action: "batch",
      writes: [doc, { action: "update", path: "jobs/missing", data: {} }],
    }),
  ).rejects.toThrow("No such document");
  expect(await data({ action: "stats" })).toEqual({
    revision: 0,
    bytes: 0,
    count: 0,
  });
  const updated = data({ action: "watch", revision: 0 });
  await data(doc);
  expect(await updated).toEqual({ revision: 1 });
  await expect(
    data({
      action: "batch",
      expectedRevision: 0,
      writes: [{ action: "delete", path: "jobs/a" }],
    }),
  ).rejects.toThrow("conflict");
  await data({
    action: "update",
    path: "jobs/a",
    data: JSON.parse('{"info":{"level":3},"__proto__":{"poisoned":true}}'),
  });
  const current = (await data({ action: "get", path: "jobs/a" }))
    .documents?.[0];
  expect(current?.data.info).toEqual({ name: "A", level: 3 });
  expect(current?.data.poisoned).toBeUndefined();
  expect(await data({ action: "clear" })).toEqual({
    count: 0,
    bytes: 0,
    revision: 3,
  });
  expect((await data({ action: "list" })).documents).toEqual([]);
});
it("filters and orders only direct children and binds all comparisons as data", async () => {
  await data({
    action: "batch",
    writes: [
      doc,
      {
        ...doc,
        path: "jobs/b",
        data: { rank: 1, info: { name: "B" }, tags: ["water"], published: 0 },
      },
      { ...doc, path: "jobs/b/parts/a" },
    ],
  });
  const query = { action: "query", path: "jobs" } as const;
  expect(
    (
      await data({
        ...query,
        orderBy: [{ field: "rank", direction: "desc" }],
        offset: 1,
        limit: 1,
      })
    ).documents?.map((c) => c.path),
  ).toEqual(["jobs/b"]);
  for (const where of [
    { field: "rank", op: ">=", value: 2 },
    { field: "published", op: "==", value: false },
    { field: "info.name", op: "in", value: ["A"] },
    { field: "tags", op: "array-contains", value: "sky" },
    { field: "rank", op: "not-in", value: [1, 3] },
  ]) {
    expect(
      (await data({ ...query, where: [where] })).documents?.map((c) => c.path),
    ).toEqual(["jobs/a"]);
  }
  await expect(
    data({ ...query, orderBy: [{ field: "rank')--" }] }),
  ).rejects.toThrow("Invalid query field");
  await expect(
    data({ ...query, where: [{ field: "rank", op: "=", value: 2 }] }),
  ).rejects.toThrow("Unknown query operator");
});
it("refuses symlinks and unreadable databases instead of creating an empty store", async () => {
  const path = join(store.artifactDir(id), "data.db");
  symlinkSync(join(root, "host.db"), path);
  await expect(data(doc)).rejects.toThrow("Invalid data file");
  rmSync(path);
  writeFileSync(path, "not a database");
  await expect(data(doc)).rejects.toThrow("unavailable");
});

function sandbox(more: Record<string, unknown> = {}) {
  const script = createContext({
    window: {},
    crypto,
    Blob,
    btoa,
    AbortController,
    setTimeout,
    clearTimeout,
    TextEncoder,
    requestAnimationFrame: (f: () => void) => {
      f();
    },
    ...more,
  });
  return (code: string): Promise<unknown> =>
    runInContext(
      `(async()=>{const install=${artifactRuntime};${code}})()`,
      script,
    );
}
it("memoizes frozen, declared namespaces and uses atomic batches and optimistic retries", async () => {
  let race = true;
  const evaluate = sandbox({
    call: async ({ request }: { request: ArtifactDbRequest }) => {
      if (
        request.action === "batch" &&
        request.expectedRevision !== undefined &&
        race
      ) {
        race = false;
        await data({ action: "update", path: "jobs/a", data: { rank: 10 } });
      }
      return data(request);
    },
  });
  expect(
    await evaluate(`
    install(call,["db","user"]);
    const api=window.claude, db=await api.use("db");
    const ref=db.collection("jobs").doc("a");
    await db.writeBatch().set(ref,{rank:1}).commit();
    await db.runTransaction(async tx=>{
      const snapshot=await tx.get(ref);
      const chained=tx.update(ref,{rank:snapshot.data().rank+1});
      if(chained!==tx || "commit" in chained)throw new Error("Exposed a non-atomic write");
    });
    const {docs}=await db.collection("jobs").where("rank",">",0).get();
    return [Object.isFrozen(api),Object.isFrozen(db),await api.use("db")===db,await api.use("mcp"),await api.use("artifact"),await (await api.use("user")).id(),docs[0].data().rank];
  `),
  ).toEqual([true, true, true, null, null, "local", 11]);
});
it("delivers onSnapshot changes from another writer and unsubscribes", async () => {
  const evaluate = sandbox({
    call: ({ request }: { request: ArtifactDbRequest }) => data(request),
    change: () => data(doc),
  });
  expect(
    await evaluate(`
    install(call,["db"]);
    const db=await window.claude.use("db");
    return new Promise((resolve,reject)=>{
      const off=db.doc("jobs/a").onSnapshot(snap=>{
        if(!snap.exists) change();
        else {off();resolve(snap.data().rank);}
      },reject);
    });
  `),
  ).toBe(2);
});
it("passes only HTML and named files on publish, plus asset uploads, through the scoped bridge", async () => {
  const call = vi.fn(async () => ({ asset: { id: "asset", size: 2 } }));
  const evaluate = sandbox({ call });
  expect(
    await evaluate(`
    install(call,["self","assets"]);
    const artifact=await window.claude.use("artifact");
    await artifact.publish("<html></html>");
    await artifact.sync(()=>({"theme.css":"body{}","old.js":null}));
    return (await (await window.claude.use("assets")).upload(new Blob(["hi"],{type:"text/plain"}))).url;
  `),
  ).toBe("/_blob/asset");
  expect(call.mock.calls).toMatchObject([
    [{ capability: "artifact", request: { content: "<html></html>" } }],
    [
      {
        capability: "artifact",
        request: {
          files: [
            { path: "theme.css", content: "body{}" },
            { path: "old.js", delete: true },
          ],
        },
      },
    ],
    [
      {
        capability: "assets",
        request: {
          action: "put",
          contentType: "text/plain",
          contentBase64: "aGk=",
        },
      },
    ],
  ]);
});
it("rejects oversized page uploads before base64 encoding or bridge calls", async () => {
  const call = vi.fn();
  const blob = new Blob([new Uint8Array(2 * 1024 * 1024 + 1)]);
  for (const action of [
    'return (await window.claude.use("artifact")).publish({"img.png":blob})',
    'return (await window.claude.use("assets")).upload(blob)',
  ]) {
    await expect(
      sandbox({ call, blob })(`install(call,["artifact","assets"]);${action}`),
    ).rejects.toThrow("source_path");
  }
  expect(call).not.toHaveBeenCalled();
});
it("hands off explicit hot state, scroll and focus without storing input values or sensitive controls", async () => {
  const focus = vi.fn();
  const scrollTo = vi.fn();
  const field = {
    tagName: "INPUT",
    id: "editor",
    type: "text",
    value: "private",
    matches: () => false,
    getAttribute: () => null,
    focus,
  };
  const document = {
    activeElement: field,
    getElementById: () => field,
    querySelectorAll: () => [field],
  };
  const capture = () =>
    sandbox({ document, window: { scrollX: 1, scrollY: 19 } })(`
    const runtime=install(()=>{},[]);
    window.claude.hot.snapshot(()=>({n:42}));
    return runtime.capture();
  `);
  const state = await capture();
  expect(state).toMatchObject({
    data: { n: 42 },
    focus: { id: "editor" },
    scroll: [1, 19],
  });
  expect(JSON.stringify(state)).not.toContain("private");
  expect(
    await sandbox({ document, state, window: { scrollTo } })(`
    const runtime=install(()=>{},[],state);
    let value;
    window.claude.hot.ready(s=>{value=s.n});
    runtime.restore();
    return value;
  `),
  ).toBe(42);
  expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  expect(scrollTo).toHaveBeenCalledWith(1, 19);
  for (const type of ["password", "hidden", "file"]) {
    field.type = type;
    expect(await capture()).not.toHaveProperty("focus");
  }
  field.type = "text";
  field.matches = () => true;
  expect(await capture()).not.toHaveProperty("focus");
});
