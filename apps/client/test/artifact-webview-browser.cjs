// Full MessageChannel integration against Blood Host over Wire WS.
// The fixture replaces only the outer native shell transport (`window.nsh`).
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { delimiter, dirname, join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { chromium } = require("playwright-core");

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function contentTypeForPath(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return "text/html; charset=utf-8";
  }
  if (lower.endsWith(".tsx") || lower.endsWith(".ts")) {
    return "text/typescript; charset=utf-8";
  }
  if (
    lower.endsWith(".mjs") ||
    lower.endsWith(".js") ||
    lower.endsWith(".jsx")
  ) {
    return "text/javascript; charset=utf-8";
  }
  if (lower.endsWith(".css")) {
    return "text/css; charset=utf-8";
  }
  if (lower.endsWith(".json")) {
    return "application/json; charset=utf-8";
  }
  return "application/octet-stream";
}

function wrapReactComponentHtml(componentPath) {
  const script = componentPath
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>React</title>
<link rel="stylesheet" href="/artifacts/_libs/fonts.css">
<script src="/artifacts/_libs/tailwind.js"></script>
<script src="/artifacts/_libs/react.js"></script>
<script src="/artifacts/_libs/react-dom.js"></script>
<script src="/artifacts/_libs/lucide.js"></script>
<script src="/artifacts/_libs/jsx.js"></script>
<style>body{margin:0;font-family:Inter,system-ui,sans-serif}</style>
</head><body>
<div id="artifact-app"></div>
<script src="${script}"></script>
<script>
(() => {
  const App = window.__yukiArtifactModule?.default ?? window.__yukiArtifactModule?.App ?? window.__yukiArtifactApp;
  const root = document.getElementById("artifact-app");
  if (!App) {
    root.textContent = "Export a default component or define App.";
    return;
  }
  class ErrorBoundary extends React.Component {
    static getDerivedStateFromError(error) { return { message: String(error) }; }
    render() {
      return this.state?.message
        ? React.createElement("pre", { style: { whiteSpace: "pre-wrap" } }, this.state.message)
        : this.props.children;
    }
  }
  ReactDOM.createRoot(root).render(React.createElement(ErrorBoundary, null, React.createElement(App)));
})();
</script>
</body></html>`;
}

/**
 * Seed a multi-file and/or capability-granted HTML artifact version directly into
 * `<dataDir>/yuki.sqlite` (`artifact` + `artifact_version` matching migrations 0063 & 0074)
 * and `<dataDir>/artifacts/<id>/v<version>/` on disk, avoiding `artifacts.create` wire args
 * that do not carry `files` or `capabilities`.
 */
function seedArtifactVersion(
  dataDir,
  {
    artifactId = `art_${randomUUID().replaceAll("-", "").slice(0, 16)}`,
    version = 1,
    title = "Untitled",
    filename = "index.html",
    entryContent,
    files = [],
    capabilities = [],
  },
) {
  const now = Date.now();
  const versionDir = join(dataDir, "artifacts", artifactId, `v${version}`);
  mkdirSync(versionDir, { recursive: true });

  const entryBytes = Buffer.from(entryContent, "utf8");
  writeFileSync(join(versionDir, filename), entryBytes);

  const manifest = [];
  for (const file of files) {
    const fileBytes = Buffer.from(file.content, "utf8");
    const targetPath = join(versionDir, file.path);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, fileBytes);
    manifest.push({
      path: file.path,
      contentType: contentTypeForPath(file.path),
      size: fileBytes.length,
      sha256: sha256Hex(fileBytes),
    });
  }

  const db = new DatabaseSync(join(dataDir, "yuki.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec("BEGIN IMMEDIATE;");
    if (version === 1) {
      db.prepare(
        `INSERT INTO artifact (
          id, title, kind, current_version, created_by_kind, pinned, kv_bytes, created_at, updated_at
        ) VALUES (?, ?, 'html', 1, 'user', 0, 0, ?, ?)`,
      ).run(artifactId, title, now, now);
    } else {
      db.prepare(
        "UPDATE artifact SET current_version = ?, updated_at = ? WHERE id = ?",
      ).run(version, now, artifactId);
    }
    db.prepare(
      `INSERT INTO artifact_version (
        artifact_id, version, filename, content_type, size, sha256, summary,
        created_by_kind, created_at, files, capabilities
      ) VALUES (?, ?, ?, ?, ?, ?, '', 'user', ?, ?, ?)`,
    ).run(
      artifactId,
      version,
      filename,
      contentTypeForPath(filename),
      entryBytes.length,
      sha256Hex(entryBytes),
      now,
      JSON.stringify(manifest),
      JSON.stringify(capabilities),
    );
    db.exec("COMMIT;");
  } catch (error) {
    try {
      db.exec("ROLLBACK;");
    } catch {
      // Ignore rollback errors if transaction was not active.
    }
    throw error;
  } finally {
    db.close();
  }
  return { id: artifactId, version };
}

test("renders TSX and resources offline in the opaque viewer and hands off state", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "yuki-viewer-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const { artifactHtmlDocument } = await import(
    "../src/pages/chat/widgets/artifact-webview.ts"
  );
  const { launchStandaloneBloodHost } = await import(
    "../../host/src/blood-host-launcher.ts"
  );
  const { connect } = await import("../../host/test/client.ts");

  const host = await launchStandaloneBloodHost({
    dataDir: root,
    migrationsDir: join(__dirname, "../../host/src/migrations"),
  });
  const client = connect(host.wsUrl);
  const browser = await chromium.launch({
    executablePath:
      process.env.CHROMIUM ||
      (process.env.PATH ?? "")
        .split(delimiter)
        .map((dir) => join(dir, "chromium"))
        .find(existsSync),
    env: { ...process.env, HOME: root },
    args: ["--disable-background-networking"],
  });
  t.after(async () => {
    client.close();
    await browser.close();
    await host.stop();
  });
  await client.greeted;

  const reactSource = `import {count} from './count';export default function App(){return <button className="p-4" onClick={()=>window.yuki.sendPrompt("review")}>{count}</button>}`;
  const reactWrapperHtml = wrapReactComponentHtml("Panel.tsx");
  const { id } = seedArtifactVersion(root, {
    version: 1,
    title: "React",
    filename: "index.html",
    entryContent: reactWrapperHtml,
    capabilities: ["db", "assets"],
    files: [
      { path: "Panel.tsx", content: reactSource },
      { path: "count.ts", content: "export const count: number = 42;" },
    ],
  });
  const errors = [];
  const drafts = [];
  let handoff;
  const render = async (
    version,
    artifactId = id,
    capabilities = ["db", "assets"],
  ) => {
    const page = await browser.newPage({ offline: true });
    // Give Chrome a committed document before attaching a sandboxed child.
    await page.goto("data:text/html,<!doctype html>");
    page.setDefaultTimeout(6500);
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        errors.push(msg.text());
      }
    });
    const token = "test-shell-nonce";
    const post = (message) =>
      page.evaluate(
        (envelope) => {
          window.postMessage(JSON.stringify(envelope), "*");
        },
        { message, token },
      );
    const [{ text: html }, { script: runtimeScript }] = await Promise.all([
      client.call("artifacts", "readText", { artifactId, version }),
      client.call("artifacts", "runtime", { artifactId, version }),
    ]);
    await page.exposeFunction("bridge", async (raw) => {
      const msg = JSON.parse(raw);
      assert.equal(msg.token, token);
      if (msg.kind === "ready") {
        await post({
          kind: "config",
          script: runtimeScript,
          capabilities,
          resources: true,
          hotState: artifactId === id ? handoff : undefined,
        });
        await post({
          kind: "content",
          final: true,
          html: `${html}<script>window.rendered = true</script>`,
        });
      } else if (msg.kind === "resource") {
        await post({
          kind: "rpc-result",
          reqId: msg.reqId,
          value: await client.call("artifacts", "resource", {
            artifactId,
            version,
            path: msg.path,
            offset: msg.offset,
            module: msg.module,
          }),
        });
      } else if (msg.kind === "page") {
        assert.ok(capabilities.includes(msg.call.capability));
        await post({
          kind: "rpc-result",
          reqId: msg.reqId,
          value: await client.call("artifacts", "page", {
            artifactId,
            version,
            call: msg.call,
          }),
        });
      } else if (msg.kind === "handoff") {
        handoff = msg.value;
        await page.evaluate(() => (window.saved = true));
      } else if (msg.kind === "draft") {
        drafts.push(msg.text);
      }
    });
    await page.evaluate(() => (window.nsh = { postMessage: window.bridge }));
    await page.setContent(artifactHtmlDocument(token));
    const frame = page.frames()[1];
    assert.ok(frame);
    try {
      await frame.waitForFunction(
        () => window.rendered && !document.body.inert,
      );
      if (artifactId === id) {
        await frame.waitForSelector("button");
      }
    } catch (error) {
      assert.deepEqual(errors, []);
      throw error;
    }
    assert.equal(await frame.evaluate(() => origin), "null");
    assert.equal(
      await frame.evaluate(() =>
        document.documentElement.outerHTML.includes("test-shell-nonce"),
      ),
      false,
    );
    assert.equal(await frame.evaluate(() => window.claude.use("mcp")), null);
    assert.equal(
      await frame.evaluate(
        () => Object.isFrozen(window.claude) && Object.isFrozen(window.yuki),
      ),
      true,
    );
    return { page, frame, post };
  };
  const first = await render(1);
  assert.equal(await first.frame.textContent("button"), "42");
  assert.equal(
    await first.frame.evaluate(
      () => getComputedStyle(document.querySelector("button")).paddingLeft,
    ),
    "16px",
  );
  await first.frame.evaluate(async () => {
    window.yuki.sendPrompt("synthetic");
    window.claude.hot.snapshot(() => ({ counter: 13 }));
    const db = await window.claude.use("db");
    await db.doc("notes/first").set({ title: "persisted" });
  });
  const asset = await first.frame.evaluate(async () => {
    const library = await window.claude.use("assets");
    const item = await library.upload(
      new Blob(
        [
          '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="12"><script>alert(1)</script><rect width="16" height="12"/></svg>',
        ],
        { type: "image/svg+xml" },
      ),
      { filename: "logo.svg" },
    );
    const img = new Image();
    img.src = await library.url(item);
    await img.decode();
    return [item.url, img.naturalWidth];
  });
  assert.equal(asset[1], 16);
  await first.frame.click("button");
  await first.post({ kind: "handoff" });
  await first.page.waitForFunction(() => window.saved);
  assert.deepEqual(drafts, ["review"]);
  await first.page.close();
  seedArtifactVersion(root, {
    artifactId: id,
    version: 2,
    title: "React",
    filename: "index.html",
    entryContent: reactWrapperHtml,
    capabilities: ["db", "assets"],
    files: [
      { path: "Panel.tsx", content: reactSource },
      { path: "count.ts", content: "export const count: number = 43;" },
    ],
  });
  const second = await render(2);
  assert.equal(await second.frame.textContent("button"), "43");
  assert.equal(
    await second.frame.evaluate(() => window.claude.hot.data.counter),
    13,
  );
  assert.equal(
    await second.frame.evaluate(
      async () =>
        (await (await window.claude.use("db")).doc("notes/first").get()).data()
          .title,
    ),
    "persisted",
  );
  assert.deepEqual(errors, []);
  const svg = await second.frame.evaluate(
    async (path) => (await fetch(path)).text(),
    asset[0],
  );
  assert.match(svg, /<rect/u);
  assert.doesNotMatch(svg, /script|alert/u);
  await second.page.close();

  const { artifact: demo } = await client.call("artifacts", "create", {
    title: "Libraries",
    kind: "html",
    content: `<link rel="stylesheet" href="/artifacts/_libs/katex.css">${[
      "three.js",
      "katex.js",
      "d3.js",
    ]
      .map((name) => `<script src="/artifacts/_libs/${name}"></script>`)
      .join("")}`,
  });
  const libs = await render(1, demo.id, []);
  const result = await libs.frame.evaluate(() => {
    katex.render("x^2", document.createElement("span"));
    return [d3.sum([1, 2]), new THREE.Vector3(3, 4, 0).length()];
  });
  assert.deepEqual(result, [3, 5]);
  assert.deepEqual(errors, []);
  await libs.page.close();

  const scripts = seedArtifactVersion(root, {
    version: 1,
    title: "Package scripts",
    filename: "index.html",
    entryContent:
      '<script src="classic.js"></script><script type="module" src="src/main.js"></script>',
    files: [
      { path: "classic.js", content: "var initial = 7;" },
      {
        path: "src/main.js",
        content:
          'import { factor } from "../math.mjs"; window.result = initial * factor;',
      },
      { path: "math.mjs", content: "export const factor = 6;" },
    ],
  });
  const modules = await render(1, scripts.id, []);
  assert.deepEqual(errors, []);
  assert.equal(await modules.frame.evaluate(() => window.result), 42);
  assert.match(
    await modules.frame.evaluate(async () =>
      (await fetch("src/main.js")).text(),
    ),
    /^import /u,
  );
  await modules.page.close();

  for (const type of [
    "docs",
    "slides",
    "design",
    "data",
    "sheets",
    "motion",
    "3d",
    "whiteboard",
  ]) {
    const { artifact, version } = await client.call(
      "artifacts",
      "createFromTemplate",
      { type },
    );
    const { page, frame } = await render(
      1,
      artifact.id,
      version.capabilities ?? [],
    );
    await frame.waitForFunction(
      () => !!document.querySelector("button,canvas,input,textarea"),
    );
    await frame.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => {
            requestAnimationFrame(() => {
              resolve();
            });
          });
        }),
    );
    assert.deepEqual(errors, [], type);
    await page.close();
  }
});
