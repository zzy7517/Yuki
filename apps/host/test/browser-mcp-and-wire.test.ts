/**
 * End-to-end integration tests for built-in `yuki-browser` MCP and Wire ops over a real `World`:
 * 1. `hello.ops` exposes all `taskWorkspace.browser*` and `browserHost.*` operations.
 * 2. Strict Leader permission boundary (double guard): Worker & ordinary chats get `yuki-browser`,
 *    while Leader sessions (Claude, Codex, Antigravity) NEVER receive `yuki-browser`, and dynamic
 *    Leader escalation fails closed on every tool call.
 * 3. Antigravity credential-free stdio bridging bridges `yuki-browser` without leaking headers.
 * 4. Real Linux `--headless=new` Chromium E2E against a local loopback HTTP fixture server
 *    (zero internet, temp dataDir, never touches `~/.yuki`): full Agent MCP interaction +
 *    `result.effects` + upload `realpath` containment + real Wire JPEG screencast + HITL takeover
 *    & `secretTaint` blocking + client disconnect survival.
 */
import { expectPresent } from "../../../test/expect-present";
import {
  defaultRuntimes,
  type McpServer,
  type Runtime,
  type SessionOptions,
} from "@botiverse/oar";
import type { ScriptedTurn } from "@botiverse/oar/testing";
import { discoverChromeExecutable } from "@yuki/browser-engine";
import {
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_HOST_ACTIONS,
  BROWSER_WORKSPACE_ACTIONS,
  browserEventTarget,
  fitsBrowserFrameData,
  type BrowserTabState,
  type TaskWorkspaceBrowserAttachResult,
  type TaskWorkspaceBrowserListResult,
  type WorkspaceBrowserEvent,
} from "@yuki/client-contracts";
import { YUKI_BROWSER_MCP_NAME, YUKI_MCP_BRIDGE_NAME } from "@yuki/runtimes";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { BROWSER_MCP_TOOL_NAMES, browserMcpTools } from "../src/mcp/browser";
import { registryOf, runtimeOf, until, World } from "./world";

interface McpCallResult {
  content: { type: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
}

async function callHttpMcp<T>(
  server: Extract<McpServer, { type: "http" }>,
  method: string,
  params: Record<string, unknown>,
): Promise<T> {
  const response = await fetch(server.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(server.headers ?? {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (response.status !== 200) {
    throw new Error(`MCP server returned HTTP ${String(response.status)}`);
  }
  const body = (await response.json()) as {
    result: T;
    error?: { message: string };
  };
  if (body.error !== undefined) {
    throw new Error(body.error.message);
  }
  return body.result;
}

function findBrowserMcp(
  turn: ScriptedTurn,
): Extract<McpServer, { type: "http" }> | undefined {
  const server = turn.options.mcpServers?.find(
    (item) => item.name === YUKI_BROWSER_MCP_NAME,
  );
  if (server === undefined || !("type" in server) || server.type !== "http") {
    return undefined;
  }
  return server;
}

describe("yuki-browser MCP permission boundaries and Wire capability advertisement", () => {
  let world: World | undefined;
  let root: string | undefined;

  afterEach(async () => {
    await world?.stop();
    world = undefined;
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("advertises all browser ops in hello.ops, mounts yuki-browser on Workers and ordinary chats, and strictly bars Leader sessions", async () => {
    root = mkdtempSync(join(tmpdir(), "yuki-browser-perm-"));
    const observed = new Map<string, readonly McpServer[]>();
    const observedOptions = new Map<string, SessionOptions>();
    let listedBrowserTools: string[] = [];

    const tokens = [
      "ORDINARY_PROJECT_CHAT",
      "ORDINARY_FREE_CHAT",
      "WORKER_TASK_EXEC",
      "LEADER_CLAUDE",
      "LEADER_CODEX",
    ];
    const makeObservedRuntime = (id: "claude" | "codex"): Runtime =>
      runtimeOf(id, async (turn) => {
        const key =
          tokens.findLast((tok) => turn.input.includes(tok)) ??
          turn.input.trim();
        observed.set(key, turn.options.mcpServers ?? []);
        observedOptions.set(key, turn.options);
        const browserServer = findBrowserMcp(turn);
        if (browserServer !== undefined && listedBrowserTools.length === 0) {
          const listed = await callHttpMcp<{ tools: { name: string }[] }>(
            browserServer,
            "tools/list",
            {},
          );
          listedBrowserTools = listed.tools.map((t) => t.name);
        }
        turn.say(`ack:${key}`);
      });

    world = await World.start({
      dataDir: join(root, "data"),
      timer: false,
      runtimes: registryOf(
        makeObservedRuntime("claude"),
        makeObservedRuntime("codex"),
      ),
    });

    // 1. Verify hello.ops includes every browser op.
    const ops = world.client.state().ops;
    for (const action of BROWSER_WORKSPACE_ACTIONS) {
      expect(ops).toContain(`taskWorkspace.${action}`);
    }
    for (const action of BROWSER_HOST_ACTIONS) {
      expect(ops).toContain(`browserHost.${action}`);
    }

    const claudeAgent = await world.agent("ClaudeAgent", "claude");
    const codexAgent = await world.agent("CodexAgent", "codex");
    const workDir = join(root, "project-dir");
    mkdirSync(workDir, { recursive: true });
    const { project } = await world.project(workDir);

    // 2. Ordinary project chat receives both `yuki` and `yuki-browser` (all 21 tools).
    const projectChat = await world.workerChat(project.id, claudeAgent.id);
    const pSent = await world.send({
      conversationId: projectChat.id,
      text: "ORDINARY_PROJECT_CHAT",
    });
    await world.settled(
      projectChat.id,
      expectPresent(pSent.replies[0]).id,
      "done",
    );
    expect(observed.get("ORDINARY_PROJECT_CHAT")?.map((s) => s.name)).toEqual([
      YUKI_MCP_BRIDGE_NAME,
      YUKI_BROWSER_MCP_NAME,
    ]);
    expect(listedBrowserTools).toEqual([...BROWSER_MCP_TOOL_NAMES]);

    // 3. Ordinary free chat (not Leader) receives `yuki-browser`.
    const freeChat = await world.conversation(claudeAgent.homeProjectId, [
      claudeAgent.id,
    ]);
    const fSent = await world.send({
      conversationId: freeChat.id,
      text: "ORDINARY_FREE_CHAT",
    });
    await world.settled(
      freeChat.id,
      expectPresent(fSent.replies[0]).id,
      "done",
    );
    expect(observed.get("ORDINARY_FREE_CHAT")?.map((s) => s.name)).toEqual([
      YUKI_MCP_BRIDGE_NAME,
      YUKI_BROWSER_MCP_NAME,
    ]);

    // 3b. Worker task execution session receives BOTH `yuki` and `yuki-browser`.
    const { tasks: createdTasks } = await world.call<{
      tasks: { id: string }[];
    }>("tasks", "create", {
      projectId: project.id,
      tasks: [
        {
          title: "WORKER_TASK_EXEC",
          description: "WORKER_TASK_EXEC",
          assignee: claudeAgent.id,
        },
      ],
    });
    expect(createdTasks).toHaveLength(1);
    await until(
      () => observed.has("WORKER_TASK_EXEC"),
      "Worker task session to open with yuki-browser",
      15_000,
    );
    expect(observed.get("WORKER_TASK_EXEC")?.map((s) => s.name)).toEqual([
      YUKI_MCP_BRIDGE_NAME,
      YUKI_BROWSER_MCP_NAME,
    ]);

    // 4. Global Leader (Claude) NEVER receives `yuki-browser` and explicitly disallows it.
    const { globalLeader: claudeLeader } = await world.call<{
      globalLeader: { conversationId: string; agentId: string };
    }>("conversations", "ensureGlobalLeader", { agentId: claudeAgent.id });
    await world.follow(`conversations.${claudeLeader.conversationId}`);
    const l1 = await world.send({
      conversationId: claudeLeader.conversationId,
      text: "LEADER_CLAUDE",
    });
    await world.settled(
      claudeLeader.conversationId,
      expectPresent(l1.replies[0]).id,
      "done",
    );
    expect(observed.get("LEADER_CLAUDE")?.map((s) => s.name)).toEqual([
      YUKI_MCP_BRIDGE_NAME,
    ]);
    expect(observedOptions.get("LEADER_CLAUDE")?.disallowedTools).toContain(
      `mcp__${YUKI_BROWSER_MCP_NAME}`,
    );

    // 5. Global Leader (Codex) NEVER receives `yuki-browser`.
    const { globalLeader: codexLeader } = await world.call<{
      globalLeader: { conversationId: string; agentId: string };
    }>("conversations", "switchGlobalLeader", {
      conversationId: claudeLeader.conversationId,
      previousAgentId: claudeLeader.agentId,
      agentId: codexAgent.id,
    });
    const l2 = await world.send({
      conversationId: codexLeader.conversationId,
      text: "LEADER_CODEX",
    });
    await world.settled(
      codexLeader.conversationId,
      expectPresent(l2.replies[0]).id,
      "done",
    );
    expect(observed.get("LEADER_CODEX")?.map((s) => s.name)).toEqual([
      YUKI_MCP_BRIDGE_NAME,
    ]);

    // 6. Dynamic Leader guard on tool handlers fails closed even if called directly.
    let becameLeader = false;
    const tools = browserMcpTools({
      browsers: world.host.product.tasks.browsers,
      owner: () => ({ conversationId: projectChat.id }),
      isLeader: () => becameLeader,
    });
    const nodesTool = expectPresent(
      tools.find((t) => t.name === "browser_nodes"),
    );
    const okRes = await nodesTool.handler(
      {},
      { signal: new AbortController().signal },
    );
    expect(typeof okRes === "object" && okRes.isError).not.toBe(true);
    becameLeader = true;
    const deniedRes = await nodesTool.handler(
      {},
      { signal: new AbortController().signal },
    );
    expect(typeof deniedRes === "object" && deniedRes.isError).toBe(true);
    expect(JSON.stringify(deniedRes)).toContain("browser_policy_denied");

    // 7. Project-shared sessions with no initial chat (`conversationId = null`) still receive
    //    `yuki-browser` and resolve the active turn's conversation dynamically.
    let activeTurnChat: string | null = null;
    const sharedBrowserServer =
      await world.host.product.tasks.serveBrowserTools(claudeAgent.id, null, {
        projectId: project.id,
        chat: () => activeTurnChat,
        isLeader: () => false,
      });
    expect(sharedBrowserServer).toBeDefined();
    try {
      const httpServer = expectPresent(sharedBrowserServer).server;
      if (!("type" in httpServer) || httpServer.type !== "http") {
        throw new Error("Expected HTTP MCP server");
      }
      // With no active turn chat, tool fails cleanly with no_workspace.
      const noChatReply = await callHttpMcp<McpCallResult>(
        httpServer,
        "tools/call",
        { name: "browser_nodes", arguments: {} },
      );
      expect(noChatReply.isError).toBe(true);

      // Once a turn binds to projectChat, browser_nodes succeeds dynamically!
      activeTurnChat = projectChat.id;
      const nodesReply = await callHttpMcp<McpCallResult>(
        httpServer,
        "tools/call",
        { name: "browser_nodes", arguments: {} },
      );
      expect(nodesReply.isError).not.toBe(true);
    } finally {
      await sharedBrowserServer?.close();
    }
  }, 60_000);

  it("bridges yuki-browser over credential-free stdio on Antigravity ordinary chats while keeping Antigravity Leaders browser-free", async () => {
    root = mkdtempSync(join(tmpdir(), "yuki-browser-agy-"));
    const realRefused =
      defaultRuntimes.get("antigravity")?.refusedSessionOptions ?? {};
    const seen = new Map<string, readonly McpServer[]>();

    const agyTokens = ["AGY_CHAT", "AGY_LEADER"];
    const base = runtimeOf("antigravity", (turn) => {
      const key =
        agyTokens.find((tok) => turn.input.includes(tok)) ?? turn.input.trim();
      seen.set(key, turn.options.mcpServers ?? []);
      turn.say("ok");
    });
    const antigravity: Runtime = {
      ...base,
      refusedSessionOptions: realRefused,
      sessionCapabilities: () => ({
        steer: true,
        images: false,
        mcpTransports: ["stdio", "http"],
      }),
    };

    world = await World.start({
      dataDir: join(root, "data"),
      timer: false,
      runtimes: registryOf(antigravity),
    });

    const agy = await world.agent("AgyWorker", "antigravity");
    const free = await world.conversation(agy.homeProjectId, [agy.id]);
    const s1 = await world.send({ conversationId: free.id, text: "AGY_CHAT" });
    await world.settled(free.id, expectPresent(s1.replies[0]).id, "done");

    const chatServers = seen.get("AGY_CHAT") ?? [];
    expect(chatServers.map((s) => s.name)).toEqual([
      YUKI_MCP_BRIDGE_NAME,
      YUKI_BROWSER_MCP_NAME,
    ]);
    // Both servers must be bridged to credential-free stdio (no Bearer headers leaked).
    for (const srv of chatServers) {
      expect("type" in srv).toBe(false);
    }
    expect(JSON.stringify(chatServers)).not.toContain("Bearer ");

    // Promote to Global Leader -> yuki-browser strictly omitted.
    const { globalLeader } = await world.call<{
      globalLeader: { conversationId: string };
    }>("conversations", "ensureGlobalLeader", { agentId: agy.id });
    await world.follow(`conversations.${globalLeader.conversationId}`);
    const s2 = await world.send({
      conversationId: globalLeader.conversationId,
      text: "AGY_LEADER",
    });
    await world.settled(
      globalLeader.conversationId,
      expectPresent(s2.replies[0]).id,
      "done",
    );
    expect(seen.get("AGY_LEADER")?.map((s) => s.name)).toEqual([
      YUKI_MCP_BRIDGE_NAME,
    ]);
  }, 60_000);
});

/* ------------------------------------------- Real Linux --headless=new E2E */

const discoveredChrome = discoverChromeExecutable({
  dataDir: join(tmpdir(), "yuki-nonexistent-probe-dir"),
});
const describeWithChrome =
  discoveredChrome.executablePath !== null ? describe : describe.skip;

const FIXTURE_HTML = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Host E2E Page 1</title></head>
  <body>
    <h1>Yuki Host Browser E2E</h1>
    <label for="user-name">Username</label>
    <input id="user-name" aria-label="Username" type="text" />
    <label for="plan-select">Plan</label>
    <select id="plan-select" aria-label="Plan">
      <option value="free">Free</option>
      <option value="pro">Pro</option>
    </select>
    <input id="doc-upload" aria-label="Document" type="file" />
    <button id="submit-btn" type="button">Save Profile</button>
    <button id="alert-btn" type="button">Show Alert</button>
    <button id="err-btn" type="button">Log Error</button>
    <button id="net-btn" type="button">Call API</button>
    <a id="page2-link" href="/page2">Next Page</a>
    <div id="status">ready</div>
    <div id="uploaded">none</div>
    <script>
      document.getElementById("submit-btn").addEventListener("click", () => {
        const u = document.getElementById("user-name").value;
        const p = document.getElementById("plan-select").value;
        document.getElementById("status").textContent = "saved:" + u + ":" + p;
      });
      document.getElementById("alert-btn").addEventListener("click", () => {
        alert("Hello from host fixture");
        document.getElementById("status").textContent = "alert-ok";
      });
      document.getElementById("err-btn").addEventListener("click", () => {
        console.error("host-e2e-synthetic-error");
      });
      document.getElementById("net-btn").addEventListener("click", async () => {
        await fetch("/api/ping", {
          headers: { Authorization: "Bearer super-secret-jwt", "X-Trace": "trace-1" }
        });
        document.getElementById("status").textContent = "api-ok";
      });
      document.getElementById("doc-upload").addEventListener("change", (ev) => {
        const f = ev.target.files && ev.target.files[0];
        document.getElementById("uploaded").textContent = f ? f.name : "none";
      });
    </script>
  </body>
</html>`;

const FIXTURE_HTML_2 = `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>Host E2E Page 2</title></head>
  <body><h1>Page Two Loaded</h1><input id="search" autofocus></body>
</html>`;

describeWithChrome(
  "real Linux --headless=new Chromium E2E (Agent MCP + Wire Screencast + HITL)",
  () => {
    let httpServer: Server | null = null;
    let baseUrl = "";
    let root = "";
    let world: World | undefined;

    beforeAll(async () => {
      root = mkdtempSync(join(tmpdir(), "yuki-browser-e2e-"));
      httpServer = createServer((req, res) => {
        if (req.url === "/page2") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(FIXTURE_HTML_2);
          return;
        }
        if (req.url === "/api/ping") {
          res.writeHead(200, {
            "content-type": "application/json",
            "set-cookie": "session=top-secret-cookie; HttpOnly",
          });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(FIXTURE_HTML);
      });
      await new Promise<void>((resolve) => {
        expectPresent(httpServer).listen(0, "127.0.0.1", () => {
          resolve();
        });
      });
      const addr = httpServer.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${String(addr.port)}`;
    });

    afterAll(async () => {
      await world?.stop();
      if (httpServer !== null) {
        await new Promise<void>((resolve) => {
          expectPresent(httpServer).close(() => {
            resolve();
          });
        });
      }
      if (root !== "") {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("drives a real headless Chromium tab via yuki-browser MCP, enforces upload containment & HITL, and streams JPEG frames over Wire", async () => {
      const workDir = join(root, "workspace");
      const outsideDir = join(root, "outside");
      mkdirSync(workDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      const insideFile = join(workDir, "sample.txt");
      const outsideFile = join(outsideDir, "secret.txt");
      const escapeLink = join(workDir, "escape-link.txt");
      writeFileSync(insideFile, "workspace upload payload\n", "utf8");
      writeFileSync(outsideFile, "outside secret\n", "utf8");
      symlinkSync(outsideFile, escapeLink);

      let capturedServer: Extract<McpServer, { type: "http" }> | undefined;
      const runtime = runtimeOf("claude", (turn) => {
        capturedServer = findBrowserMcp(turn);
        turn.say("ready");
      });

      world = await World.start({
        dataDir: join(root, "data"),
        timer: false,
        runtimes: registryOf(runtime),
        browsers: {
          managedLaunch: {
            executablePath: expectPresent(discoveredChrome.executablePath),
            noSandbox: true,
            // Allow the same cold start under CI load as chromium.integration.test.ts.
            launchTimeoutMs: 30_000,
          },
        },
      });

      const { project } = await world.project(workDir);
      const agent = await world.agent("BrowserWorker", "claude");
      const chat = await world.workerChat(project.id, agent.id);
      const dirId = expectPresent(expectPresent(project.directories)[0]).id;
      const wireTarget = { conversationId: chat.id, directoryId: dirId };

      // Open session so host mounts `yuki-browser` MCP server for this workspace.
      const wake = await world.send({ conversationId: chat.id, text: "wake" });
      await world.settled(chat.id, expectPresent(wake.replies[0]).id, "done");
      expect(capturedServer).toBeDefined();
      const mcp = expectPresent(capturedServer);

      const callTool = async (
        name: string,
        args: Record<string, unknown>,
      ): Promise<McpCallResult> =>
        callHttpMcp<McpCallResult>(mcp, "tools/call", {
          name,
          arguments: args,
        });

      const parseJson = <T>(res: McpCallResult): T => {
        const text = res.content.find((c) => c.type === "text")?.text ?? "";
        expect(res.isError, text).not.toBe(true);
        return JSON.parse(text) as T;
      };

      // 1. Open tab and verify ARIA snapshot + `@eN` interaction + `result.effects`.
      const opened = parseJson<{ browser: { browserId: string } }>(
        await callTool("browser_open", { url: `${baseUrl}/` }),
      );
      const browserId = opened.browser.browserId;

      const snap = parseJson<{ tree: string; refCount: number; title: string }>(
        await callTool("browser_snapshot", { browserId, interactive: true }),
      );
      expect(snap.title).toBe("Host E2E Page 1");
      expect(snap.refCount).toBeGreaterThan(0);

      const findRef = (label: string): string => {
        const line = snap.tree
          .split("\n")
          .find((row) => row.includes(label) && /\[ref=@e\d+\b/u.test(row));
        const match = line?.match(/\[ref=(@e\d+)\b/u);
        if (match?.[1] === undefined || match[1] === "") {
          throw new Error(
            `Could not find ref for "${label}" in:\n${snap.tree}`,
          );
        }
        return match[1];
      };

      const userRef = findRef("Username");
      const planRef = findRef("Plan");
      const saveRef = findRef("Save Profile");
      const alertRef = findRef("Show Alert");
      const errRef = findRef("Log Error");
      const netRef = findRef("Call API");

      await callTool("browser_fill", {
        browserId,
        ref: userRef,
        value: "Alice",
      });
      await callTool("browser_select", {
        browserId,
        ref: planRef,
        values: ["pro"],
      });
      const clickRes = parseJson<{ effects: { title: string } }>(
        await callTool("browser_click", { browserId, ref: saveRef }),
      );
      expect(clickRes.effects.title).toBe("Host E2E Page 1");

      const statusEval = parseJson<{ value: string }>(
        await callTool("browser_evaluate", {
          browserId,
          expression: 'document.getElementById("status").textContent',
        }),
      );
      expect(statusEval.value).toBe("saved:Alice:pro");

      // Non-blocking alert dialog reported in `result.effects.dialogsHandled`.
      const alertRes = parseJson<{
        effects: {
          dialogsHandled: { dialogType: string; accepted: boolean }[];
        };
      }>(await callTool("browser_click", { browserId, ref: alertRef }));
      expect(alertRes.effects.dialogsHandled).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ dialogType: "alert", accepted: true }),
        ]),
      );

      // Console error captured in `result.effects.newConsoleErrors` and `browser_console`.
      const errRes = parseJson<{ effects: { newConsoleErrors: string[] } }>(
        await callTool("browser_click", { browserId, ref: errRef }),
      );
      expect(errRes.effects.newConsoleErrors.join(" ")).toContain(
        "host-e2e-synthetic-error",
      );
      expect(
        await world.call("taskWorkspace", "browserConsole", {
          ...wireTarget,
          browserId,
        }),
      ).toMatchObject({
        entries: expect.arrayContaining([
          expect.objectContaining({
            text: "host-e2e-synthetic-error",
            url: `${baseUrl}/`,
          }),
        ]),
      });
      const consoleRes = parseJson<{
        entries: { level: string; text: string }[];
      }>(await callTool("browser_console", { browserId, level: "error" }));
      expect(
        consoleRes.entries.some((e) =>
          e.text.includes("host-e2e-synthetic-error"),
        ),
      ).toBe(true);

      // Network capture strips sensitive `Authorization` and `Set-Cookie` headers.
      await callTool("browser_click", { browserId, ref: netRef });
      await callTool("browser_wait", {
        browserId,
        text: "api-ok",
        timeoutMs: 5000,
      });
      const netRes = parseJson<{
        entries: {
          url: string;
          requestHeaders?: Record<string, string>;
          responseHeaders?: Record<string, string>;
        }[];
      }>(await callTool("browser_network", { browserId, includeBody: true }));
      const ping = netRes.entries.find((e) => e.url.includes("/api/ping"));
      expect(ping).toBeDefined();
      expect(JSON.stringify(ping)).not.toContain("super-secret-jwt");
      expect(JSON.stringify(ping)).not.toContain("top-secret-cookie");

      // Screenshot returns a valid PNG image content block over MCP.
      const shotRes = await callTool("browser_screenshot", { browserId });
      expect(shotRes.isError).not.toBe(true);
      const imgBlock = shotRes.content.find((c) => c.type === "image");
      expect(imgBlock?.mimeType).toBe("image/png");
      expect(imgBlock?.data?.startsWith("iVBORw0KGgo")).toBe(true);

      // Upload realpath containment: inside workspace succeeds, outside & symlink escape fail closed!
      const uploadRef = findRef("Document");

      const okUpload = await callTool("browser_upload", {
        browserId,
        ref: uploadRef,
        paths: ["sample.txt"],
      });
      expect(okUpload.isError).not.toBe(true);
      const uploadedEval = parseJson<{ value: string }>(
        await callTool("browser_evaluate", {
          browserId,
          expression: 'document.getElementById("uploaded").textContent',
        }),
      );
      expect(uploadedEval.value).toBe("sample.txt");

      const outsideUpload = await callTool("browser_upload", {
        browserId,
        ref: uploadRef,
        paths: [outsideFile],
      });
      expect(outsideUpload.isError).toBe(true);
      expect(JSON.stringify(outsideUpload)).toContain("browser_policy_denied");

      const symlinkUpload = await callTool("browser_upload", {
        browserId,
        ref: uploadRef,
        paths: [escapeLink],
      });
      expect(symlinkUpload.isError).toBe(true);
      expect(JSON.stringify(symlinkUpload)).toContain("browser_policy_denied");

      // 2. Real Wire Screencast + Ack + HITL takeover & secretTaint against the SAME live tab.
      const frames: (WorkspaceBrowserEvent & { kind: "frame" })[] = [];
      world.client.wire.onEvent(browserEventTarget(browserId), (ev) => {
        if (ev.name === "frame") {
          frames.push(ev.data as WorkspaceBrowserEvent & { kind: "frame" });
        }
      });
      world.client.wire.subscribe(browserEventTarget(browserId));

      const attached = await world.call<TaskWorkspaceBrowserAttachResult>(
        "taskWorkspace",
        "browserAttach",
        {
          ...wireTarget,
          browserId,
          viewerId: "wire-viewer-1",
          viewport: BROWSER_DEFAULT_VIEWPORT,
        },
      );
      expect(attached.ackWindow).toBe(1);
      expect(attached.browser.viewerCount).toBe(1);

      // Trigger visual update via navigation so Chromium emits a screencast frame.
      await world.call("taskWorkspace", "browserNavigate", {
        ...wireTarget,
        browserId,
        action: { kind: "url", url: `${baseUrl}/page2` },
      });
      await until(
        () => frames.length > 0,
        "real JPEG screencast frame over wire",
        15_000,
      );
      expect(fitsBrowserFrameData(expectPresent(frames[0]).jpegBase64)).toBe(
        true,
      );
      expect(expectPresent(frames[0]).viewerId).toBe("wire-viewer-1");
      await world.call("taskWorkspace", "browserFrameAck", {
        ...wireTarget,
        browserId,
        viewerId: "wire-viewer-1",
        seq: expectPresent(frames[0]).seq,
      });

      // A screencast frame can arrive before Chromium applies autofocus on page 2.
      // Wait for the actual input target without clicking it or taking control.
      const focused = await callTool("browser_wait", {
        browserId,
        selector: "#search:focus",
        timeoutMs: 5000,
      });
      expect(parseJson(focused)).toMatchObject({ matched: true });

      // The first keystroke takes control without losing text.
      for (const event of [
        { kind: "key", action: "down", key: "a", code: "KeyA", text: "a" },
        { kind: "key", action: "up", key: "a", code: "KeyA" },
        { kind: "insertText", text: "你好" },
      ]) {
        await world.call("taskWorkspace", "browserInput", {
          ...wireTarget,
          browserId,
          event,
        });
      }
      expect(
        JSON.stringify(
          await callTool("browser_navigate", { browserId, url: baseUrl }),
        ),
      ).toContain("browser_control_conflict");
      await world.call("taskWorkspace", "browserControl", {
        ...wireTarget,
        browserId,
        action: { kind: "release" },
      });
      expect(
        parseJson<{ value: string }>(
          await callTool("browser_evaluate", {
            browserId,
            expression: 'document.getElementById("search").value',
          }),
        ).value,
      ).toBe("a你好");

      // Human takeover blocks Agent MCP mutations.
      const taken = await world.call<{ state: BrowserTabState }>(
        "taskWorkspace",
        "browserControl",
        { ...wireTarget, browserId, action: { kind: "takeover" } },
      );
      expect(taken.state.control).toBe("human");
      const blockedNav = await callTool("browser_navigate", {
        browserId,
        url: `${baseUrl}/`,
      });
      expect(blockedNav.isError).toBe(true);
      expect(JSON.stringify(blockedNav)).toContain("browser_control_conflict");

      // secretTaint blocks Agent evaluate & console.
      await world.call("taskWorkspace", "browserControl", {
        ...wireTarget,
        browserId,
        action: { kind: "secretTaint", enabled: true },
      });
      await expect(
        world.call("taskWorkspace", "browserConsole", {
          ...wireTarget,
          browserId,
        }),
      ).rejects.toMatchObject({ problem: { code: "browser_policy_denied" } });
      const blockedEval = await callTool("browser_evaluate", {
        browserId,
        expression: "1 + 1",
      });
      expect(blockedEval.isError).toBe(true);
      expect(JSON.stringify(blockedEval)).toContain("browser_policy_denied");

      // Release -> Agent resumes and navigates cleanly.
      await world.call("taskWorkspace", "browserControl", {
        ...wireTarget,
        browserId,
        action: { kind: "release" },
      });
      const resumed = parseJson<{
        effects: { urlChanged: boolean; title: string };
      }>(await callTool("browser_navigate", { browserId, url: `${baseUrl}/` }));
      expect(resumed.effects.urlChanged).toBe(true);
      expect(resumed.effects.title).toBe("Host E2E Page 1");

      // Detach viewer -> tab survives in browserList; then close cleanly.
      await world.call("taskWorkspace", "browserDetach", {
        ...wireTarget,
        browserId,
        viewerId: "wire-viewer-1",
      });
      const listAfterDetach = await world.call<TaskWorkspaceBrowserListResult>(
        "taskWorkspace",
        "browserList",
        wireTarget,
      );
      expect(listAfterDetach.browsers).toHaveLength(1);
      expect(expectPresent(listAfterDetach.browsers[0]).viewerCount).toBe(0);

      const closed = parseJson<{ closed: boolean }>(
        await callTool("browser_close", { browserId }),
      );
      expect(closed.closed).toBe(true);
    }, 90_000);
  },
);
