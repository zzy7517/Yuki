/**
 * Real headless Chromium integration tests (`--headless=new`) against a local
 * loopback HTTP fixture server (zero internet access, temp dataDir, never touches `~/.yuki`).
 * Automatically skips gracefully when no Chromium/Chrome binary is present in the environment.
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  BrowserEngine,
  discoverChromeExecutable,
  isBrowserEngineError,
  type ScreencastFrame,
} from "../src/index";

// Never inspect live `~/.yuki` in tests; probe only env/system Chromium here.
const discoveredChrome = discoverChromeExecutable({
  dataDir: join(tmpdir(), "yuki-nonexistent-probe-dir"),
});
const describeWithChrome =
  discoveredChrome.executablePath !== null ? describe : describe.skip;

let httpServer: Server | null = null;
let baseUrl = "";
let tempRoot = "";
let dataDir = "";
let workspaceDir = "";
let outsideDir = "";
let insideFile = "";
let outsideFile = "";
let launchedWsUrl = "";

const HTML_PAGE_ONE = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Yuki Browser Test Page 1</title>
    <style>
      body { font-family: sans-serif; margin: 24px; height: 2200px; }
      button, input, select { font-size: 16px; padding: 6px; margin: 4px; }
    </style>
  </head>
  <body>
    <h1>Fixture Page One</h1>
    <label for="name-input">Name</label>
    <input id="name-input" aria-label="Name" type="text" />
    <label for="role-select">Role</label>
    <select id="role-select" aria-label="Role">
      <option value="dev">Developer</option>
      <option value="ops">Operations</option>
    </select>
    <input id="file-upload" aria-label="Upload File" type="file" />
    <button id="submit-btn" type="button">Submit Form</button>
    <button id="alert-btn" type="button">Trigger Alert</button>
    <button id="error-btn" type="button">Log Error</button>
    <a id="next-link" href="/page2">Go Page 2</a>
    <a id="popup-link" href="/page2" target="_blank" rel="opener">Open Popup</a>
    <div id="status">idle</div>
    <div id="upload-name">none</div>
    <script>
      document.getElementById("submit-btn").addEventListener("click", () => {
        const name = document.getElementById("name-input").value;
        const role = document.getElementById("role-select").value;
        document.getElementById("status").textContent = "submitted:" + name + ":" + role;
      });
      document.getElementById("alert-btn").addEventListener("click", () => {
        alert("Dialog from page");
        document.getElementById("status").textContent = "alert-done";
      });
      document.getElementById("error-btn").addEventListener("click", () => {
        console.error("synthetic-console-error");
      });
      document.getElementById("file-upload").addEventListener("change", (ev) => {
        const files = ev.target.files;
        document.getElementById("upload-name").textContent = files && files[0] ? files[0].name : "none";
      });
    </script>
  </body>
</html>`;

const HTML_PAGE_TWO = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Yuki Browser Test Page 2</title>
  </head>
  <body>
    <h1>Fixture Page Two</h1>
    <button id="fetch-secret-btn" type="button">Fetch Secret API</button>
    <div id="api-out">waiting</div>
    <script>
      document.getElementById("fetch-secret-btn").addEventListener("click", async () => {
        const res = await fetch("/api/secret", {
          headers: {
            "Authorization": "Bearer top-secret-token",
            "X-Public-Header": "visible-value"
          }
        });
        const data = await res.json();
        document.getElementById("api-out").textContent = data.status;
      });
    </script>
  </body>
</html>`;

describeWithChrome(
  "Real Chromium integration (--headless=new + loopback attach)",
  () => {
    beforeAll(async () => {
      tempRoot = await mkdtemp(join(tmpdir(), "yuki-browser-int-"));
      dataDir = join(tempRoot, "data");
      workspaceDir = join(tempRoot, "workspace");
      outsideDir = join(tempRoot, "outside");
      await mkdir(workspaceDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      insideFile = join(workspaceDir, "sample.txt");
      outsideFile = join(outsideDir, "private.txt");
      await writeFile(insideFile, "workspace upload payload");
      await writeFile(outsideFile, "outside secret");

      httpServer = createServer((req, res) => {
        const reqUrl = req.url ?? "/";
        if (reqUrl === "/page2") {
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(HTML_PAGE_TWO);
          return;
        }
        if (reqUrl === "/api/secret") {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Set-Cookie": "session_token=secret123; Path=/",
            "X-Server-Tag": "yuki-test",
          });
          res.end(JSON.stringify({ status: "api-ok" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(HTML_PAGE_ONE);
      });

      await new Promise<void>((resolve) => {
        httpServer?.listen(0, "127.0.0.1", () => {
          resolve();
        });
      });
      const address = httpServer.address();
      if (address !== null && typeof address === "object") {
        baseUrl = `http://127.0.0.1:${String(address.port)}`;
      }
    });

    afterAll(async () => {
      if (httpServer !== null) {
        const srv = httpServer;
        httpServer = null;
        await new Promise<void>((resolve) => {
          srv.close(() => {
            resolve();
          });
        });
      }
      if (tempRoot.length > 0) {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });

    it("drives real headless Chromium across all core primitives, security rails, screencast, contexts, and attach mode", {
      timeout: 60_000,
    }, async () => {
      const engine = new BrowserEngine({
        mode: "managed",
        managed: {
          dataDir,
          headless: true,
          noSandbox: true,
          launchTimeoutMs: 30_000,
        },
        defaultAllowedUploadRoots: [workspaceDir],
        onEvent: (event) => {
          if (event.type === "browserStarted") {
            launchedWsUrl = event.wsUrl;
          }
        },
      });

      try {
        const tab = await engine.openTab({ url: `${baseUrl}/` });
        const tabHandle = engine.getTab(tab.tabId);
        expect(engine.listTabs()).toHaveLength(1);
        expect(tab.url).toBe(`${baseUrl}/`);
        expect(tab.title).toBe("Yuki Browser Test Page 1");

        // URL allowlist enforcement
        await expect(
          tabHandle.navigate("file:///etc/passwd"),
        ).rejects.toSatisfy((error: unknown) =>
          isBrowserEngineError(error, "URL_BLOCKED"),
        );
        await expect(tabHandle.navigate("chrome://settings")).rejects.toSatisfy(
          (error: unknown) => isBrowserEngineError(error, "URL_BLOCKED"),
        );

        // ARIA snapshot + @eN refs + delta
        const snap1 = await tabHandle.snapshot({ interactive: true });
        expect(snap1.isDelta).toBe(false);
        expect(snap1.refs.length).toBeGreaterThanOrEqual(4);
        const nameRef = snap1.refs.find((r) => r.name === "Name")?.ref;
        const roleRef = snap1.refs.find((r) => r.name === "Role")?.ref;
        const submitRef = snap1.refs.find((r) => r.name === "Submit Form")?.ref;
        const alertRef = snap1.refs.find(
          (r) => r.name === "Trigger Alert",
        )?.ref;
        expect(nameRef).toBeDefined();
        expect(roleRef).toBeDefined();
        expect(submitRef).toBeDefined();
        expect(alertRef).toBeDefined();

        // Interact via @eN refs: fill, select, click
        await tabHandle.fill(nameRef ?? "#name-input", "Alice");
        await tabHandle.select(roleRef ?? "#role-select", "ops");
        await tabHandle.click(submitRef ?? "#submit-btn");

        const statusVal = await tabHandle.evaluate(
          "document.getElementById('status').textContent",
        );
        expect(statusVal.value).toBe("submitted:Alice:ops");

        // Delta snapshot reflects updated value
        const snapDelta = await tabHandle.snapshot({
          interactive: true,
          delta: true,
        });
        expect(snapDelta.isDelta).toBe(true);
        expect(snapDelta.changed).toBe(true);

        // Type + press + scroll + human IME insertText
        await tabHandle.fill("#name-input", "");
        await tabHandle.type("#name-input", "Hello");
        await tabHandle.dispatchHumanInput({
          kind: "insertText",
          text: "世界",
        });
        await tabHandle.press("Tab");
        const typedVal = await tabHandle.evaluate(
          "document.getElementById('name-input').value",
        );
        expect(typedVal.value).toBe("Hello世界");

        await tabHandle.scroll({ deltaY: 300 });

        // Upload inside workspace succeeds; outside workspace is blocked
        await tabHandle.upload("#file-upload", [insideFile]);
        const uploadedName = await tabHandle.evaluate(
          "document.getElementById('upload-name').textContent",
        );
        expect(uploadedName.value).toBe("sample.txt");

        await expect(
          tabHandle.upload("#file-upload", [outsideFile]),
        ).rejects.toSatisfy((error: unknown) =>
          isBrowserEngineError(error, "UPLOAD_PATH_BLOCKED"),
        );

        // Non-blocking JS alert dialog handled cleanly + captured in effects
        const alertResult = await tabHandle.click(alertRef ?? "#alert-btn");
        expect(alertResult.effects.dialogsHandled).toEqual([
          { type: "alert", message: "Dialog from page", accepted: true },
        ]);

        // Console error captured in result.effects
        const errClick = await tabHandle.click("#error-btn");
        expect(
          errClick.effects.newConsoleErrors.some((msg) =>
            msg.includes("synthetic-console-error"),
          ),
        ).toBe(true);

        // Same-document #hash navigation resolves cleanly without hanging
        const hashNav = await tabHandle.navigate(`${baseUrl}/#sec-1`);
        expect(hashNav.url).toBe(`${baseUrl}/#sec-1`);
        expect(hashNav.effects.loadError).toBeNull();

        // Popup link adoption: effects.openedTabIds returns a real, usable tabId
        const popupClick = await tabHandle.click("#popup-link");
        expect(popupClick.effects.openedTabIds.length).toBeGreaterThanOrEqual(
          1,
        );
        const popupTabId = popupClick.effects.openedTabIds[0];
        expect(popupTabId).toBeDefined();
        if (popupTabId !== undefined) {
          const popupTabInfo = engine.getTab(popupTabId).info();
          expect(popupTabInfo.tabId).toBe(popupTabId);
          await engine.closeTab(popupTabId);
        }

        // Navigate to Page 2, fetch API with sensitive headers, verify redaction + back/reload
        const nav2 = await tabHandle.navigate(`${baseUrl}/page2`);
        expect(nav2.effects.urlChanged).toBe(true);
        expect(nav2.title).toBe("Yuki Browser Test Page 2");

        await tabHandle.click("#fetch-secret-btn");
        await tabHandle.wait({ text: "api-ok", timeoutMs: 5000 });

        const apiNet = await tabHandle.network({
          urlContains: "/api/secret",
        });
        expect(apiNet.length).toBeGreaterThanOrEqual(1);
        const apiEntry = apiNet.at(-1);
        expect(apiEntry?.status).toBe(200);
        expect(apiEntry?.requestHeaders.Authorization).toBeUndefined();
        expect(apiEntry?.requestHeaders.authorization).toBeUndefined();
        expect(apiEntry?.responseHeaders["Set-Cookie"]).toBeUndefined();
        expect(apiEntry?.responseHeaders["set-cookie"]).toBeUndefined();

        // secretTaint blocks evaluate, console, and network body reads
        tabHandle.setSecretTaint(true);
        await expect(tabHandle.evaluate("document.title")).rejects.toSatisfy(
          (error: unknown) =>
            isBrowserEngineError(error, "SECRET_TAINT_BLOCKED"),
        );
        expect(() => tabHandle.console()).toThrow(/secretTaint/u);
        await expect(
          tabHandle.network({ includeBody: true }),
        ).rejects.toSatisfy((error: unknown) =>
          isBrowserEngineError(error, "SECRET_TAINT_BLOCKED"),
        );
        tabHandle.setSecretTaint(false);

        // Back & reload
        const backRes = await tabHandle.back();
        expect(backRes.url).toBe(`${baseUrl}/#sec-1`);
        const reloadRes = await tabHandle.reload();
        expect(reloadRes.url).toBe(`${baseUrl}/#sec-1`);

        // PNG screenshot returns valid PNG magic header
        const shot = await tabHandle.screenshot();
        const pngBytes = Buffer.from(shot.dataBase64, "base64");
        expect(pngBytes.subarray(0, 4).toString("hex")).toBe("89504e47");

        // On-demand Screencast streams real JPEG frames with ack
        let latestFrame: ScreencastFrame | undefined = undefined;
        // A resize can flush one final frame at the previous viewport. Check
        // the actual JPEG SOF0 dimensions, not just the requested CDP limits.
        const expectFrame = async (dpr: number) => {
          await vi.waitFor(
            () => {
              expect(latestFrame).toMatchObject({ width: 800, height: 600 });
              const jpeg = Buffer.from(latestFrame?.dataBase64 ?? "", "base64");
              expect(jpeg.subarray(0, 2).toString("hex")).toBe("ffd8");
              const sof = jpeg.indexOf(Buffer.from("ffc0", "hex"));
              expect(sof).toBeGreaterThan(0);
              expect(jpeg.readUInt16BE(sof + 7)).toBe(800 * dpr);
              expect(jpeg.readUInt16BE(sof + 5)).toBe(600 * dpr);
            },
            { timeout: 3000 },
          );
        };
        await tabHandle.attachScreencast("int-viewer", {
          viewport: { width: 800, height: 600, dpr: 2 },
          onFrame: (frame) => {
            latestFrame = frame;
            tabHandle.ackScreencastFrame("int-viewer", frame.seq);
          },
        });
        await tabHandle.scroll({ deltaY: 120 });
        await expectFrame(2);
        await tabHandle.updateViewport("int-viewer", {
          width: 800,
          height: 600,
          dpr: 1,
        });
        await expectFrame(1);
        await tabHandle.detachScreencast("int-viewer");
        expect(tabHandle.screencastStats().running).toBe(false);

        // Incognito context isolates cookies from persistent default profile
        await tabHandle.evaluate(
          "document.cookie = 'yuki_k=default_val; path=/'",
        );
        const incognitoTab = await engine.openTab({
          url: `${baseUrl}/`,
          context: "incognito",
        });
        const incCookie = await engine
          .getTab(incognitoTab.tabId)
          .evaluate("document.cookie");
        expect(incCookie.value).toBe("");
        await engine.closeTab(incognitoTab.tabId);

        // Attach mode connects over loopback port and does NOT kill Chromium on close
        const parsedWs = new URL(launchedWsUrl);
        const attachEngine = new BrowserEngine({
          mode: "attach",
          attach: { target: Number(parsedWs.port) },
        });
        const attachedTab = await attachEngine.openTab({
          url: `${baseUrl}/page2`,
        });
        expect(attachedTab.title).toBe("Yuki Browser Test Page 2");
        await attachEngine.close();

        // Original managed engine tab still responds after attachEngine.close()!
        const stillAlive = await tabHandle.evaluate("1 + 2");
        expect(stillAlive.value).toBe(3);
      } finally {
        await engine.close();
      }
    });
  },
);
