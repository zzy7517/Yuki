// Full MessageChannel integration against Blood Host over Wire WS.
// The fixture replaces only the outer native shell transport (`window.nsh`).
const assert = require("node:assert/strict");
const { existsSync, mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { delimiter, join } = require("node:path");
const { test } = require("node:test");
const { chromium } = require("playwright-core");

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
  const {
    artifact: { id },
  } = await client.call("artifacts", "create", {
    kind: "html",
    title: "React",
    filename: "Panel.tsx",
    capabilities: ["db", "assets"],
    files: [{ path: "count.ts", content: "export const count: number = 42;" }],
    content: reactSource,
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
  await client.call("artifacts", "create", {
    artifactId: id,
    expectedVersion: 1,
    content: reactSource,
    files: [{ path: "count.ts", content: "export const count: number = 43;" }],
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

  const { artifact: scripts } = await client.call("artifacts", "create", {
    title: "Package scripts",
    kind: "html",
    content:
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
