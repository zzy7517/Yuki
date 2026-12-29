import type { HostToolResult } from "@botiverse/oar/mcp";
import { discoverChromeExecutable } from "@yuki/browser-engine";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { Artifacts } from "../src/artifacts";
import { verifyArtifactHtml } from "../src/artifacts/check";
import { artifactTools } from "../src/artifacts/tools";
import { Conversations, Timeline } from "../src/conversations/store";
import { openDatabase, loadMigrations, applyMigrations } from "../src/db";
import { Projects } from "../src/projects";
import { Store } from "@yuki/host-core/store";
import { projectRows } from "./project-rows";

const cleanup: Array<() => void> = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const close of cleanup.splice(0)) {
    close();
  }
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "yuki-check-test-"));
  const db = openDatabase(join(root, "host.db"));
  cleanup.push(() => {
    db.close();
    rmSync(root, { force: true, recursive: true });
  });
  applyMigrations(
    db,
    loadMigrations(
      fileURLToPath(new URL("../src/migrations/", import.meta.url)),
    ),
  );
  const store = new Store(db);
  store.run(
    "INSERT INTO machine (id, kind, name, created_at) VALUES ('m', 'primary', 'Local', 1)",
  );
  projectRows(db, { id: "p", machineId: "m", path: root });
  store.run(
    "INSERT INTO conversation (id, scope, project_id, kind, name, created_at, updated_at) VALUES ('c','project','p','group','Chat',1,1)",
  );
  const projects = new Projects(store);
  const artifacts = new Artifacts(store, { dir: join(root, "artifacts") });
  const tools = artifactTools(
    {
      artifacts,
      projects,
      primaryId: "m",
      machineOf: () => {
        throw new Error("No machine");
      },
      agentOf: (name) => ({ name }),
      conversations: new Conversations(store, { now: Date.now }),
      timeline: new Timeline(store, { now: Date.now }),
      board: { find: () => undefined },
    },
    {
      role: "chat",
      agentId: "a",
      agentMachineId: () => "m",
      conversationId: () => "c",
      project: () => projects.get("p"),
      replyMessageId: () => undefined,
      workspace: async () => undefined,
    },
  );
  async function call(
    name: string,
    args: Record<string, unknown>,
  ): Promise<HostToolResult> {
    const tool = tools.find((t) => t.name === name);
    if (!tool) {
      throw new Error(`Missing artifact tool ${name}`);
    }
    return tool.handler(args, { signal: AbortSignal.timeout(50_000) });
  }
  const write = (args: Record<string, unknown>) => call("write_artifact", args);
  const id = (): string => {
    const result = artifacts.list()[0];
    if (!result) {
      throw new Error("No artifact published");
    }
    return result.id;
  };
  return { root, artifacts, call, write, id };
}

function text(result: HostToolResult): string {
  return typeof result === "string"
    ? result
    : result.content
        .flatMap((c) => (c.type === "text" ? [c.text] : []))
        .join("\n");
}

it("keeps the title when it cannot serve as an HTML entry name", async () => {
  const { write, artifacts, id } = fixture();
  const page = { kind: "html", title: "Page #1", content: "one" };
  await write(page);
  expect(artifacts.get(id())).toMatchObject({
    title: page.title,
    filename: "index.html",
  });
});

it("validates the entry before publishing and isolates concurrent companion changes", async () => {
  const { write, artifacts, id, call } = fixture();
  await write({
    kind: "html",
    title: "Page",
    content: "one",
    filename: "index.html",
  });
  const artifact_id = id();
  const base = { artifact_id, expected_version: 1 };
  const [invalid, added, stale] = await Promise.all([
    write({ ...base, filename: "con.html", content: "bad" }),
    write({ ...base, files: [{ path: "Café.js", content: "const a = 1" }] }),
    write({ ...base, files: [{ path: "other.js", content: "b" }] }),
  ]);
  expect(text(invalid)).toContain("safe relative artifact path");
  expect(text(added)).toContain("v2");
  expect(text(stale)).toContain("version_conflict");
  expect(
    await write({ artifact_id, filename: "CAFÉ.js", content: "collision" }),
  ).toMatchObject({ isError: true });
  expect(artifacts.get(artifact_id)?.currentVersion).toBe(2);
  await write({ artifact_id, content: "three" });
  const read = async (version: number): Promise<HostToolResult> =>
    call("read_artifact", { artifact_id, version, path: "Café.js" });
  expect(await read(1)).toMatchObject({ isError: true });
  expect(text(await read(2))).toContain("const a = 1");
  expect(text(await read(3))).toContain("const a = 1");
  await expect(artifacts.readText(artifact_id, 2)).resolves.toMatchObject({
    text: "one",
  });
  await expect(artifacts.readText(artifact_id, 3)).resolves.toMatchObject({
    text: "three",
  });
});

it("keeps companion paths in summary and pagination hints", async () => {
  const { write, id, call } = fixture();
  await write({
    kind: "html",
    title: "Demo",
    content: '<script src="main.js"></script>',
    files: [{ path: "main.js", content: "let a = 1;\na++;" }],
  });
  const target = { artifact_id: id(), path: "main.js" };
  expect(
    text(await call("read_artifact", { ...target, max_lines: 1 })),
  ).toContain('version=1, path="main.js", start_line=2');
  expect(
    text(await call("read_artifact", { ...target, detail: "summary" })),
  ).toContain('version=1, path="main.js", detail="content"');
});

it("applies literal sequential edits without rewriting or racing a newer version", async () => {
  const { write, artifacts, id } = fixture();
  await write({ kind: "markdown", title: "Doc", content: "a-b-a\r\nc" });
  const artifact_id = id();
  const replace = (old_str: string, new_str: string) => ({ old_str, new_str });
  const patch = (old_str: string) =>
    write({ artifact_id, expected_version: 1, edits: [replace(old_str, "x")] });
  expect(text(await patch("a"))).toContain("ambiguous");
  expect(text(await patch("none"))).toContain("not found");
  expect(text(await patch(""))).toContain("nonempty");
  expect(
    await write({ artifact_id, edits: [replace("b", "x")], content: "oops" }),
  ).toMatchObject({ isError: true });
  expect(
    await write({ artifact_id, edits: [replace("b", "x")], source_path: "x" }),
  ).toMatchObject({ isError: true });
  expect(
    await write({
      artifact_id,
      edits: [replace("b", "x"), replace("BAD", "oops")],
    }),
  ).toMatchObject({ isError: true });
  const request = {
    artifact_id,
    edits: [
      { ...replace("a", "$&"), replace_all: true },
      replace("b", "B"),
      replace("B", "C"),
    ],
  };
  const results = await Promise.all([write(request), write(request)]);
  expect(
    results.map(text).filter((s) => s.includes("version_conflict")),
  ).toHaveLength(1);
  expect(text(await patch("C"))).toContain("version_conflict");
  expect((await artifacts.readText(artifact_id, 1)).text).toBe("a-b-a\r\nc");
  expect((await artifacts.readText(artifact_id, 2)).text).toBe("$&-C-$&\r\nc");
});

it("patches companion and entry atomically and refuses path escapes and oversized replace_all", async () => {
  const { write, id, call, artifacts } = fixture();
  const published = await write({
    title: "Package",
    files: [
      {
        path: "index.html",
        content: '<div>one</div><script src="main.js"></script>',
      },
      { path: "main.js", content: 'const one="one";' },
    ],
  });
  expect(text(published)).toContain('{"issues":[]}');
  const artifact_id = id();
  const update = (path: string) =>
    write({
      artifact_id,
      expected_version: 1,
      edits: [
        { old_str: "one", new_str: "two" },
        { path, old_str: "one", new_str: "two", replace_all: true },
      ],
    });
  expect(await update("../../secrets")).toMatchObject({ isError: true });
  expect(text(await update("main.js"))).toContain("v2");
  expect(
    text(await call("read_artifact", { artifact_id, path: "main.js" })),
  ).toContain('const two="two";');
  expect((await artifacts.readText(artifact_id)).text).toContain(
    "<div>two</div>",
  );
  expect(
    text(
      await write({
        artifact_id,
        edits: [
          {
            path: "main.js",
            old_str: "two",
            new_str: "x".repeat(1024 * 1024 + 1),
            replace_all: true,
          },
        ],
      }),
    ),
  ).toContain("exceeds");
  expect(artifacts.get(artifact_id)?.currentVersion).toBe(2);
});

it("verifies HTML without treating raw script contents as tags or blocking publication", async () => {
  expect(
    verifyArtifactHtml(
      `<!-- <span> --><div title=">"><script>if(1 < 2){const x="<div>";claude.use("db")}</script></div><img src="/_blob/x"><script src="/artifacts/_libs/react.js"></script>`,
      { filename: "page.html", capabilities: ["db"] },
      ["x"],
    ),
  ).toEqual([]);
  const { write, id, call } = fixture();
  const res = await write({
    title: "Issues",
    kind: "html",
    content:
      '<p><b></div><script type="application/json">{</script><script>claude.use("db")</script><img src="x.png"><img src="/_blob/y"><a href="https://example.invalid/">x</a>',
  });
  expect(text(res)).toContain("Published");
  const verify = text(
    await call("check_artifact", { artifact_id: id(), action: "verify" }),
  );
  for (const code of [
    "invalid_json_script",
    "undeclared_capability",
    "external_url",
    "missing_asset",
    "missing_file",
    "unbalanced_tag",
  ]) {
    expect(text(res)).toContain(code);
    expect(verify).toContain(code);
  }
});

it("uses template grants only on creation and preserves explicitly revoked capabilities", async () => {
  const { write, id, artifacts } = fixture();
  await write({ type: "docs" });
  const artifact_id = id();
  const grants = () => artifacts.get(artifact_id)?.versions[0]?.capabilities;
  expect(grants()).toEqual(["db"]);
  await write({ artifact_id, type: "docs", capabilities: [] });
  expect(grants()).toEqual([]);
  await write({ artifact_id, type: "slides" });
  expect(grants()).toEqual([]);
  await write({ artifact_id, type: "docs", capabilities: ["assets"] });
  await write({ artifact_id, type: "3d" });
  expect(grants()).toEqual(["assets"]);
  expect(artifacts.get(artifact_id)?.currentVersion).toBe(5);
});

it("keeps a concurrent rename while loading a replacement template unless a new title was requested", async () => {
  const { write, id, artifacts } = fixture();
  await write({ type: "docs", title: "Original" });
  const artifact_id = id();
  const updating = write({ artifact_id, type: "slides" });
  // The tool has read the current metadata and is awaiting the template file.
  artifacts.updateMeta(artifact_id, { title: "Renamed" });
  await updating;
  expect(artifacts.get(artifact_id)).toMatchObject({
    title: "Renamed",
    currentVersion: 2,
  });
  await write({ artifact_id, type: "docs", title: "Requested" });
  expect(artifacts.get(artifact_id)?.title).toBe("Requested");
});

it("creates a template and manages assets independently of versions", async () => {
  const { write, id, call, artifacts } = fixture();
  expect(text(await write({ type: "docs", title: "Brief" }))).toContain(
    "Published",
  );
  const artifact_id = id();
  const result = await write({
    artifact_id,
    assets: {
      action: "put",
      filename: "sample.csv",
      content: "ID,Name\n1,Yuki",
    },
  });
  const assetId = (await artifacts.asset(artifact_id, { action: "list" }))
    .assets?.[0]?.id;
  expect(assetId).toBeTruthy();
  expect(text(result)).toContain(`/_blob/${assetId}`);
  expect(text(await call("list_artifacts", { artifact_id }))).toContain(
    "sample.csv",
  );
  expect(
    text(await call("read_artifact", { artifact_id, asset_id: assetId })),
  ).toContain(Buffer.from("ID,Name\n1,Yuki").toString("base64"));
  expect(
    text(
      await write({
        artifact_id,
        expected_version: 2,
        assets: { action: "delete", id: assetId },
      }),
    ),
  ).toContain("version_conflict");
  expect(
    text(
      await write({ artifact_id, assets: { action: "delete", id: assetId } }),
    ),
  ).toContain('"deleted":true');
  expect(artifacts.get(artifact_id)?.currentVersion).toBe(1);
});

it("does not let new tools read or mutate out-of-scope pages", async () => {
  const { artifacts, write, call } = fixture();
  const { artifact } = await artifacts.write({
    title: "Private",
    kind: "html",
    bytes: Buffer.from("<p>secret</p>"),
    actor: { kind: "user", agentId: null },
  });
  const artifact_id = artifact.id;
  for (const result of [
    await call("list_artifacts", { artifact_id }),
    await call("artifact_data", {
      artifact_id,
      action: "get",
      path: "posts/a",
    }),
    await call("artifact_data", {
      artifact_id,
      action: "delete",
      path: "posts/a",
    }),
    await call("read_artifact", { artifact_id, path: "index.html" }),
    await call("check_artifact", { artifact_id, action: "preview" }),
    await write({
      artifact_id,
      assets: { action: "put", content: "hi", filename: "x.txt" },
    }),
    await write({ artifact_id, edits: [{ old_str: "secret", new_str: "!" }] }),
  ]) {
    expect(text(result)).toContain("Permission denied");
  }
});

const chrome = discoverChromeExecutable({
  dataDir: join(tmpdir(), "unused-browser-probe"),
});
it.skipIf(chrome.executablePath === null || chrome.executablePath === "")(
  "renders in isolated real Chromium tabs, reports failures, captures PNG",
  { timeout: 60_000 },
  async () => {
    vi.stubEnv("YUKI_CHROME_NO_SANDBOX", "1");
    const { write, call, id } = fixture();
    await write({
      kind: "html",
      title: "Preview",
      content: `<div style="width:800px">wide</div><img src="missing.png">
    <script src="probe.js"></script>`,
      files: [
        {
          path: "probe.js",
          content:
            "if(window.origin==='null' && !window.yuki)console.error('preview-error');throw new Error('preview-exception');",
        },
      ],
    });
    const result = await call("check_artifact", {
      artifact_id: id(),
      action: "preview",
      widths: [360, 1200],
      screenshot: true,
    });
    const message = text(result);
    expect(message).toContain("preview-error");
    expect(message).toContain("preview-exception");
    expect(message).toContain('"failedRequests":["');
    expect(message).toContain('"brokenImages":["');
    expect(message).toContain('"horizontalOverflow":true');
    expect(message).toContain('"horizontalOverflow":false');
    expect(message).not.toContain("127.0.0.1:");
    expect(
      typeof result === "string"
        ? []
        : result.content.filter(
            (c) =>
              c.type === "image" &&
              c.mimeType === "image/png" &&
              c.data.startsWith("iVBORw0"),
          ),
    ).toHaveLength(2);
  },
);

it.skipIf(chrome.executablePath === null || chrome.executablePath === "")(
  "blocks an unexpected document navigation before any request reaches the target",
  { timeout: 60_000 },
  async () => {
    vi.stubEnv("YUKI_CHROME_NO_SANDBOX", "1");
    const { write, id, call } = fixture();
    let hits = 0;
    const sink = createServer((_req, res) => {
      hits++;
      res.end("should never reach");
    });
    sink.listen(0, "127.0.0.1");
    await once(sink, "listening");
    try {
      const address = sink.address();
      if (address === null || typeof address === "string") {
        throw new Error("No local listener");
      }
      await write({
        title: "Blocked",
        kind: "html",
        content: `<script>location.href="http://127.0.0.1:${address.port}/leave"</script>`,
      });
      const result = await call("check_artifact", {
        artifact_id: id(),
        action: "preview",
        widths: [480],
        screenshot: true,
      });
      expect(text(result)).toMatch(/restricted preview|left its sandbox/u);
      expect(result).toMatchObject({ isError: true });
      expect(hits).toBe(0);
    } finally {
      sink.close();
      sink.closeAllConnections();
      await once(sink, "close");
    }
  },
);

it("gates artifact_data on a live db declaration and keeps the owner's clear operation out of agent tools", async () => {
  const { write, call, id, artifacts } = fixture();
  await write({ title: "DB", kind: "html", content: "<main>DB</main>" });
  const data = (args: Record<string, unknown>) =>
    call("artifact_data", { artifact_id: id(), ...args });
  expect(text(await data({ action: "list" }))).toContain("not enabled");
  await write({
    artifact_id: id(),
    content: "<main>DB</main>",
    capabilities: ["db"],
  });
  expect(
    text(
      await data({
        action: "set",
        path: "items/1",
        data: { label: "untrusted" },
      }),
    ),
  ).toContain('"count":1');
  expect(text(await data({ action: "query", path: "items" }))).toContain(
    '"label":"untrusted"',
  );
  expect(text(await data({ action: "clear" }))).toContain("Unknown");
  expect(text(await data({ action: "stats" }))).toContain('"count":1');
  artifacts.softDelete(id());
  expect(
    text(
      await call("artifact_data", { artifact_id: "missing", action: "list" }),
    ),
  ).toContain("No such artifact");
});
