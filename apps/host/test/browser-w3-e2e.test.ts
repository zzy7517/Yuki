/**
 * Wave 3 end-to-end tests covering all 3 embedded browser execution chains and daily UX features:
 * 1. Linux Host Scenario A: `<select>` CDP popup -> response -> DOM change, clipboard copy/cut/paste
 *    with password & `secretTaint` guards, isolated download staging -> chunked transfer -> Yuki
 *    `Attachments` store (never auto-executed), named/incognito profiles, and `secretTaint` login
 *    handoff hard-blocking `evaluate` / `console` / `network(includeBody)`.
 * 2. SSH Node Scenario A + B: `SshBrowsers` / `attachSshBrowserNodes` wired into `TaskBrowsers` &
 *    `BrowserNodeRegistry` + `yuki-browser` MCP: automatic registration on connect, eviction on
 *    disconnect, workspace-default routing on SSH Linux dev (Scenario A), explicit `MacBook-Pro-96`
 *    selection from Linux Host (Scenario B, managed + attach loopback), cross-machine upload denial,
 *    and Leader hard refusal.
 * 3. Desktop Client `/ws` Reverse Registration Scenario B: real `runBrowserCompanionStdio` NDJSON
 *    companion <-> `browserHost.register` / `browserHost.reply` / `browserHost.unregister` Wire ops
 *    <-> `yuki-browser` MCP: managed & loopback attach Chrome, ack-gated frames, EMBRACE guardrails,
 *    and automatic node eviction + managed Chromium teardown on toggle-off or socket drop.
 */
import { expectPresent } from "../../../test/expect-present";
import type { HostTool, HostToolResult } from "@botiverse/oar";
import {
  BrowserEngine,
  type CdpSocket,
  type EngineEvent,
} from "@yuki/browser-engine";
import {
  BROWSER_DEFAULT_VIEWPORT,
  BROWSER_HOST_COMMAND_EVENT_NAME,
  BROWSER_MAX_FRAME_BYTES,
  MAX_ATTACHMENT_BYTES,
  browserEventTarget,
  type BrowserHostArgs,
  type BrowserHostCommandEvent,
  type BrowserHostResults,
  type WorkspaceBrowserDownloadEvent,
  type WorkspaceBrowserSelectPopupEvent,
} from "@yuki/client-contracts";
import type { EventFrame } from "@yuki/client-wire-proto";
import type {
  DaemonNotificationName,
  Hello,
  MethodName,
  ParamsOf,
  ReplyOf,
} from "@yuki/remote-protocol";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Attachments } from "../src/attachments";
import {
  runBrowserCompanionStdio,
  type CompanionOutboundFrame,
} from "../src/browser-companion";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { browserMcpTools } from "../src/mcp/browser";
import { registerBrowserOps } from "../src/pipe/browser-ops";
import { createWire } from "@yuki/host-core/pipe/wire-service";
import {
  attachSshBrowserNodes,
  REQUIRED_REMOTE_BROWSER_CAPABILITIES,
  type SshBrowserHostsPort,
} from "../src/ssh/browsers";
import type { SshHostRecord } from "../src/ssh/hosts";
import type { RemoteProgram } from "../src/ssh/remote";
import { Store } from "@yuki/host-core/store";
import { TaskBrowsers } from "../src/tasks/browser";
import type { BoundCheckout, Owner } from "../src/tasks/task-workspace";
import { Refusal } from "@yuki/host-core/wire";

/* --------------------------------------------------- Rich mock CDP server */

interface MockSelectState {
  selectedIndex: number;
  changeEvents: number;
  options: readonly { label: string; disabled?: boolean }[];
}

class RichFakeCdpServer {
  #nextTarget = 1;
  #nextSession = 1;
  readonly #sessions = new Map<
    string,
    {
      targetId: string;
      url: string;
      title: string;
      inputValue: string;
      inputSelection: [number, number];
      inputType: string;
      select: MockSelectState;
    }
  >();
  readonly #sockets = new Set<RichFakeCdpSocket>();
  public launchedManaged = 0;
  public closedManaged = 0;
  public downloadDir: string | null = null;
  public downloadEventsEnabled = false;
  public pastedTexts: string[] = [];

  public connect = async (_wsUrl: string): Promise<CdpSocket> => {
    const socket = new RichFakeCdpSocket(this);
    this.#sockets.add(socket);
    return socket;
  };

  public launchManaged = async () => {
    this.launchedManaged += 1;
    let closed = false;
    return {
      wsUrl: `ws://127.0.0.1:9999/devtools/browser/fake-${this.launchedManaged}`,
      pid: 51_000 + this.launchedManaged,
      executablePath: "/fake/chromium",
      userDataDir: "/tmp/fake-profile",
      onExit: () => () => undefined,
      close: async () => {
        if (closed) {
          return;
        }
        closed = true;
        this.closedManaged += 1;
        for (const s of [...this.#sockets]) {
          s.close();
        }
      },
    };
  };

  public sessionIds(): string[] {
    return [...this.#sessions.keys()];
  }

  public sessionState(sessionId: string) {
    return this.#sessions.get(sessionId);
  }

  public emitBrowserEvent(method: string, params: Record<string, unknown>) {
    const msg = JSON.stringify({ method, params });
    for (const sock of this.#sockets) {
      sock.deliver(msg);
    }
  }

  public emitSessionEvent(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ) {
    const msg = JSON.stringify({ method, sessionId, params });
    for (const sock of this.#sockets) {
      sock.deliver(msg);
    }
  }

  public handleCommand(socket: RichFakeCdpSocket, raw: string): void {
    const req = JSON.parse(raw) as {
      id: number;
      method: string;
      params?: Record<string, unknown>;
      sessionId?: string;
    };
    const reply = (result: Record<string, unknown>) => {
      socket.deliver(JSON.stringify({ id: req.id, result }));
    };
    const sess =
      req.sessionId !== undefined && req.sessionId !== ""
        ? this.#sessions.get(req.sessionId)
        : undefined;
    switch (req.method) {
      case "Browser.setDownloadBehavior": {
        this.downloadDir =
          typeof req.params?.downloadPath === "string"
            ? req.params.downloadPath
            : null;
        this.downloadEventsEnabled = req.params?.eventsEnabled === true;
        reply({});
        return;
      }
      case "Target.setDiscoverTargets":
      case "Page.enable":
      case "DOM.enable":
      case "Network.enable":
      case "Log.enable":
      case "Accessibility.enable":
      case "Runtime.enable":
      case "Emulation.setDeviceMetricsOverride":
      case "Page.startScreencast":
      case "Page.stopScreencast":
      case "Page.screencastFrameAck":
      case "Runtime.releaseObject":
      case "Browser.close":
      case "Target.disposeBrowserContext":
        reply({});
        return;
      case "Target.createBrowserContext":
        reply({ browserContextId: `ctx-${this.#nextTarget}` });
        return;
      case "Target.createTarget":
        reply({ targetId: `target-${this.#nextTarget++}` });
        return;
      case "Target.attachToTarget": {
        const sessionId = `sess-${this.#nextSession++}`;
        this.#sessions.set(sessionId, {
          targetId: String(req.params?.targetId ?? ""),
          url: "about:blank",
          title: "Blank",
          inputValue: "hello world",
          inputSelection: [0, 5],
          inputType: "text",
          select: {
            selectedIndex: 0,
            changeEvents: 0,
            options: [
              { label: "Staging" },
              { label: "Production" },
              { label: "Locked", disabled: true },
            ],
          },
        });
        reply({ sessionId });
        return;
      }
      case "Target.closeTarget": {
        const targetId = String(req.params?.targetId ?? "");
        for (const [sid, s] of this.#sessions) {
          if (s.targetId === targetId) {
            this.#sessions.delete(sid);
          }
        }
        reply({ success: true });
        return;
      }
      case "Page.getFrameTree":
        reply({ frameTree: { frame: { id: "frame-main" } } });
        return;
      case "Page.getNavigationHistory":
        reply({
          currentIndex: 0,
          entries: [
            {
              id: 1,
              url: sess?.url ?? "about:blank",
              title: sess?.title ?? "Blank",
            },
          ],
        });
        return;
      case "Page.navigate": {
        const url = String(req.params?.url ?? "about:blank");
        if (sess) {
          sess.url = url;
          sess.title = `Title:${url}`;
        }
        reply({ frameId: "frame-main", loaderId: "loader-1" });
        socket.deliver(
          JSON.stringify({
            method: "Page.lifecycleEvent",
            sessionId: req.sessionId,
            params: {
              name: "load",
              frameId: "frame-main",
              loaderId: "loader-1",
            },
          }),
        );
        return;
      }
      case "Network.getResponseBody":
        reply({
          body: `{"secret":"body-for-${String(req.params?.requestId ?? "")}"}`,
          base64Encoded: false,
        });
        return;
      case "Accessibility.getFullAXTree":
        reply({
          nodes: [
            {
              nodeId: "1",
              role: { value: "RootWebArea" },
              name: { value: sess?.title ?? "Blank" },
              childIds: ["2"],
            },
            {
              nodeId: "2",
              backendDOMNodeId: 201,
              role: { value: "button" },
              name: { value: "Sign In" },
              childIds: [],
            },
          ],
        });
        return;
      case "Input.insertText": {
        const text = String(req.params?.text ?? "");
        this.pastedTexts.push(text);
        if (sess) {
          sess.inputValue += text;
        }
        reply({});
        return;
      }
      case "Input.dispatchMouseEvent":
      case "Input.dispatchKeyEvent":
        reply({});
        return;
      case "Runtime.evaluate": {
        const expr = String(req.params?.expression ?? "");
        const returnByValue = req.params?.returnByValue === true;
        // `<select>` hit-test probe from BrowserTab.dispatchHumanInput
        if (!returnByValue && expr.includes('closest("select")')) {
          if (expr.includes("elementFromPoint(120, 140)")) {
            reply({ result: { type: "object", objectId: "obj-select-1" } });
            return;
          }
          reply({ result: { type: "object", subtype: "null", value: null } });
          return;
        }
        // Clipboard copy/cut probe from BrowserTab.clipboardAction
        if (expr.includes("selectionStart") && sess) {
          if (sess.inputType === "password") {
            reply({ result: { type: "string", value: "" } });
            return;
          }
          const [start, end] = sess.inputSelection;
          const selected = sess.inputValue.slice(start, end);
          if (expr.includes("if (true && selected.length > 0")) {
            sess.inputValue =
              sess.inputValue.slice(0, start) + sess.inputValue.slice(end);
            sess.inputSelection = [start, start];
          }
          reply({ result: { type: "string", value: selected } });
          return;
        }
        reply({ result: { type: "string", value: `eval:${expr}` } });
        return;
      }
      case "Runtime.callFunctionOn": {
        const objectId = String(req.params?.objectId ?? "");
        const fn = String(req.params?.functionDeclaration ?? "");
        if (objectId === "obj-select-1" && sess) {
          if (fn.includes("getBoundingClientRect")) {
            reply({
              result: {
                type: "object",
                value: {
                  bounds: { x: 100, y: 120, width: 180, height: 32 },
                  multiple: false,
                  options: sess.select.options.map((opt, index) => ({
                    index,
                    label: opt.label,
                    disabled: Boolean(opt.disabled),
                    selected: index === sess.select.selectedIndex,
                  })),
                },
              },
            });
            return;
          }
          if (fn.includes('dispatchEvent(new Event("change"')) {
            const args = req.params?.arguments as
              | { value?: number[] }[]
              | undefined;
            const picked = args?.[0]?.value?.[0];
            if (
              typeof picked === "number" &&
              picked >= 0 &&
              picked < sess.select.options.length &&
              sess.select.options[picked]?.disabled !== true
            ) {
              sess.select.selectedIndex = picked;
              sess.select.changeEvents += 1;
            }
            reply({ result: { type: "boolean", value: true } });
            return;
          }
        }
        reply({ result: { type: "boolean", value: true } });
        return;
      }
      default:
        reply({});
    }
  }
}

class RichFakeCdpSocket implements CdpSocket {
  readonly #server: RichFakeCdpServer;
  readonly #onMsg = new Set<(data: string) => void>();
  readonly #onClose = new Set<(code: number, reason: string) => void>();
  readonly #onErr = new Set<(error: Error) => void>();
  #closed = false;

  public constructor(server: RichFakeCdpServer) {
    this.#server = server;
  }

  public send(data: string): void {
    if (this.#closed) {
      return;
    }
    queueMicrotask(() => {
      if (!this.#closed) {
        this.#server.handleCommand(this, data);
      }
    });
  }

  public deliver(data: string): void {
    if (this.#closed) {
      return;
    }
    for (const fn of [...this.#onMsg]) {
      fn(data);
    }
  }

  public close(code = 1000, reason = ""): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const fn of [...this.#onClose]) {
      fn(code, reason);
    }
  }

  public onMessage(handler: (data: string) => void): () => void {
    this.#onMsg.add(handler);
    return () => {
      this.#onMsg.delete(handler);
    };
  }

  public onClose(handler: (code: number, reason: string) => void): () => void {
    this.#onClose.add(handler);
    return () => {
      this.#onClose.delete(handler);
    };
  }

  public onError(handler: (error: Error) => void): () => void {
    this.#onErr.add(handler);
    return () => {
      this.#onErr.delete(handler);
    };
  }
}

function makeJpegBase64(bytes = 64): string {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff]),
    Buffer.alloc(bytes - 3, 0x33),
  ]).toString("base64");
}

function makeBoundCheckout(input: {
  scope: string;
  path: string;
  machineId: string;
  local: boolean;
}): BoundCheckout {
  return {
    key: `key:${input.scope}`,
    base: null,
    scope: input.scope,
    directoryId: "dir-1",
    machineId: input.machineId,
    path: input.path,
    local: input.local,
    warn: () => undefined,
    machine: {} as BoundCheckout["machine"],
  };
}

async function waitFor<T>(
  fn: () => T | undefined,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) {
      return val;
    }
    await new Promise((r) => {
      setTimeout(r, 10);
    });
  }
  throw new Error("Timed out waiting for condition");
}

interface McpToolResultObject {
  content: readonly { type: string; text?: string }[];
  isError?: boolean;
}

async function invokeTool(
  tools: Map<string, HostTool>,
  name: string,
  args: Readonly<Record<string, unknown>>,
): Promise<McpToolResultObject> {
  const tool = tools.get(name);
  if (tool === undefined) {
    throw new Error(`Missing MCP tool: ${name}`);
  }
  const res: HostToolResult = await tool.handler(args, {
    signal: new AbortController().signal,
  });
  if (typeof res === "string") {
    return { content: [{ type: "text", text: res }] };
  }
  return res as McpToolResultObject;
}

function parseMcpJson(result: McpToolResultObject): Record<string, unknown> {
  const first = result.content.find((item) => item.type === "text");
  return JSON.parse(first?.text ?? "{}") as Record<string, unknown>;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

/* ------------------------------------ Chain 1: Linux Host Scenario A */

describe("Chain 1 — Linux Host Scenario A UX & security E2E", () => {
  it("supports <select> popup extraction/response, clipboard with password/secretTaint guards, download relay into Attachments, and secretTaint MCP hard-blocking", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "yuki-w3-chain1-"));
    const db = openDatabase(join(tempDir, "yuki.sqlite"));
    applyMigrations(
      db,
      loadMigrations(
        fileURLToPath(new URL("../src/migrations/", import.meta.url)),
      ),
    );
    const store = new Store(db);
    store.run(
      "INSERT INTO task (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      "task-a",
      "Browser W3 task",
      "in_progress",
      1000,
      1000,
    );
    const attachments = new Attachments(store, {
      dir: join(tempDir, "attachments"),
    });
    const wire = createWire();
    const events: EventFrame[] = [];
    wire.attachSink(({ frame }) => {
      if (frame.type === "event") {
        events.push(frame);
      }
    });

    const cdp = new RichFakeCdpServer();
    const wsPath = join(tempDir, "repo-a");
    mkdirSync(wsPath, { recursive: true });
    const browsers = new TaskBrowsers({
      wire,
      attachments,
      workspace: {
        where: async (owner: Owner): Promise<BoundCheckout> => {
          if (owner === "task-a") {
            return makeBoundCheckout({
              scope: "scope:task-a",
              path: wsPath,
              machineId: "linux-dev",
              local: true,
            });
          }
          throw new Refusal("no_workspace", "missing");
        },
      },
      primary: { id: "linux-dev", name: "Linux Dev" },
      dataDir: tempDir,
      warn: () => undefined,
      timer: false,
      createLocalEngine: ({ mode, attachPort, onEvent }) =>
        new BrowserEngine({
          mode,
          ...(mode === "attach"
            ? { attach: { target: attachPort ?? 9222 } }
            : { managed: { dataDir: tempDir } }),
          socketFactory: cdp.connect,
          launchManaged: cdp.launchManaged,
          onEvent: (ev: EngineEvent) => {
            onEvent(ev);
          },
        }),
    });
    const offOps = registerBrowserOps(wire, browsers);
    cleanups.push(async () => {
      offOps();
      await browsers.dispose();
      wire.dispose();
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    });

    // 1) Open default profile tab + verify named/incognito profiles too.
    const opened = await browsers.open("task-a", undefined, {
      url: "https://app.example.com/form",
    });
    const browserId = opened.browser.browserId;
    expect(opened.browser.profile).toEqual({ kind: "named", name: "default" });
    expect(cdp.downloadEventsEnabled).toBe(true);
    expect(cdp.downloadDir).toBeTruthy();

    const namedTab = await browsers.open("task-a", undefined, {
      profile: { kind: "named", name: "qa-profile" },
    });
    const incogTab = await browsers.open("task-a", undefined, {
      profile: { kind: "incognito" },
    });
    expect(namedTab.browser.profile).toEqual({
      kind: "named",
      name: "qa-profile",
    });
    expect(incogTab.browser.profile).toEqual({ kind: "incognito" });

    wire.subscribe(1, browserEventTarget(browserId));
    const mainSessionId = expectPresent(cdp.sessionIds()[0]);

    // 2) Native <select> popup extraction + response -> updates DOM value & fires change!
    await browsers.input("task-a", undefined, browserId, {
      kind: "mouse",
      action: "down",
      x: 120,
      y: 140,
      button: "left",
    });
    const selectEv = await waitFor(
      () =>
        events.find(
          (ev) =>
            ev.target === browserEventTarget(browserId) &&
            ev.name === "selectPopup",
        )?.data as WorkspaceBrowserSelectPopupEvent | undefined,
    );
    expect(selectEv.options).toHaveLength(3);
    expect(selectEv.options[1]).toMatchObject({
      index: 1,
      label: "Production",
    });
    expect(selectEv.options[2]?.disabled).toBe(true);

    await browsers.input("task-a", undefined, browserId, {
      kind: "selectPopupResponse",
      popupId: selectEv.popupId,
      selectedIndices: [1],
    });
    expect(cdp.sessionState(mainSessionId)?.select.selectedIndex).toBe(1);
    expect(cdp.sessionState(mainSessionId)?.select.changeEvents).toBe(1);

    // 3) Clipboard copy/cut/paste + password protection
    const copied = await browsers.input("task-a", undefined, browserId, {
      kind: "clipboard",
      action: "copy",
    });
    expect(copied.clipboardText).toBe("hello");

    const cut = await browsers.input("task-a", undefined, browserId, {
      kind: "clipboard",
      action: "cut",
    });
    expect(cut.clipboardText).toBe("hello");
    expect(cdp.sessionState(mainSessionId)?.inputValue).toBe(" world");

    await browsers.input("task-a", undefined, browserId, {
      kind: "clipboard",
      action: "paste",
      text: "yuki-paste",
    });
    expect(cdp.pastedTexts).toContain("yuki-paste");

    // Password input never exposes clipboard text
    expectPresent(cdp.sessionState(mainSessionId)).inputType = "password";
    const pwdCopy = await browsers.input("task-a", undefined, browserId, {
      kind: "clipboard",
      action: "copy",
    });
    expect(pwdCopy.clipboardText).toBe("");
    expectPresent(cdp.sessionState(mainSessionId)).inputType = "text";

    // 4) Isolated download staging -> chunked relay into Yuki Attachments store
    const dlGuid = "dl-guid-1";
    const dlBytes = Buffer.from("report,ok\n1,2\n", "utf8");
    writeFileSync(join(expectPresent(cdp.downloadDir), dlGuid), dlBytes);
    cdp.emitBrowserEvent("Browser.downloadWillBegin", {
      frameId: "frame-main",
      guid: dlGuid,
      url: "https://app.example.com/report.csv",
      suggestedFilename: "report.csv",
    });
    cdp.emitBrowserEvent("Browser.downloadProgress", {
      guid: dlGuid,
      totalBytes: dlBytes.byteLength,
      receivedBytes: dlBytes.byteLength,
      state: "completed",
    });

    const completedDl = await waitFor(() => {
      const match = events.find(
        (ev) =>
          ev.target === browserEventTarget(browserId) &&
          ev.name === "download" &&
          (ev.data as WorkspaceBrowserDownloadEvent).state === "completed",
      );
      return match?.data as WorkspaceBrowserDownloadEvent | undefined;
    });
    expect(completedDl.attachment).toBeDefined();
    expect(completedDl.attachment?.name).toBe("report.csv");
    expect(completedDl.attachment?.size).toBe(dlBytes.byteLength);
    const savedOnDisk = await attachments.read(
      expectPresent(completedDl.attachment).id,
    );
    expect(savedOnDisk).toBeDefined();
    expect(await readFile(expectPresent(savedOnDisk).path)).toEqual(dlBytes);

    // 5) secretTaint login handoff via yuki-browser MCP: hard-blocks evaluate/console/network body
    const tools = new Map(
      browserMcpTools({
        browsers,
        owner: () => "task-a",
        agentLabel: () => "Worker",
        isLeader: () => false,
      }).map((tool) => [tool.name, tool]),
    );

    // Emit one clean console + network entry before secretTaint.
    cdp.emitSessionEvent(mainSessionId, "Runtime.consoleAPICalled", {
      type: "log",
      args: [{ type: "string", value: "public-log" }],
    });
    cdp.emitSessionEvent(mainSessionId, "Network.requestWillBeSent", {
      requestId: "req-public",
      request: {
        url: "https://app.example.com/public",
        method: "GET",
        headers: { Authorization: "Bearer SHOULD-STRIP" },
      },
    });

    // Enable secretTaint during login handoff.
    await browsers.control("task-a", undefined, browserId, {
      kind: "secretTaint",
      enabled: true,
    });

    // Capture sensitive console & network events while secretTaint is ON.
    cdp.emitSessionEvent(mainSessionId, "Runtime.consoleAPICalled", {
      type: "log",
      args: [{ type: "string", value: "super-secret-otp-999999" }],
    });
    cdp.emitSessionEvent(mainSessionId, "Network.requestWillBeSent", {
      requestId: "req-login",
      request: {
        url: "https://app.example.com/login",
        method: "POST",
        headers: { Cookie: "sid=secret" },
      },
    });

    // Human can still paste OTP/password while secretTaint is active, but copy is blocked.
    await browsers.input("task-a", undefined, browserId, {
      kind: "clipboard",
      action: "paste",
      text: "123456",
    });
    expect(cdp.pastedTexts).toContain("123456");
    const taintedCopy = await browsers.input("task-a", undefined, browserId, {
      kind: "clipboard",
      action: "copy",
    });
    expect(taintedCopy.clipboardText).toBeUndefined();

    // Agent evaluate, console, network(includeBody), and click are ALL hard-blocked!
    for (const [toolName, args] of [
      ["browser_evaluate", { browserId, expression: "document.cookie" }],
      ["browser_console", { browserId }],
      ["browser_network", { browserId, includeBody: true }],
      ["browser_click", { browserId, x: 10, y: 10 }],
    ] as const) {
      const res = await invokeTool(tools, toolName, args);
      expect(res.isError).toBe(true);
      expect(parseMcpJson(res).error).toBe("browser_policy_denied");
    }

    // Human releases control -> Agent resumes; tainted console/network bodies stay hidden!
    await browsers.control("task-a", undefined, browserId, { kind: "release" });
    const evalAfter = await invokeTool(tools, "browser_evaluate", {
      browserId,
      expression: "1+1",
    });
    expect(evalAfter.isError).not.toBe(true);

    const consoleAfter = parseMcpJson(
      await invokeTool(tools, "browser_console", { browserId }),
    );
    const consoleTexts = (consoleAfter.entries as { text: string }[]).map(
      (e) => e.text,
    );
    expect(consoleTexts).toContain("public-log");
    expect(consoleTexts).not.toContain("super-secret-otp-999999");

    const networkAfter = parseMcpJson(
      await invokeTool(tools, "browser_network", {
        browserId,
        includeBody: true,
      }),
    );
    const netEntries = networkAfter.entries as {
      requestId: string;
      requestHeaders: Record<string, string>;
      responseBody?: string;
    }[];
    const pubReq = netEntries.find((e) => e.requestId === "req-public");
    const loginReq = netEntries.find((e) => e.requestId === "req-login");
    expect(pubReq?.requestHeaders.Authorization).toBeUndefined();
    expect(pubReq?.responseBody).toContain("req-public");
    expect(loginReq?.requestHeaders.Cookie).toBeUndefined();
    expect(loginReq?.responseBody).toBeUndefined();
  });

  it("rejects oversized browser downloads cleanly without writing into Attachments", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "yuki-w3-dl-limit-"));
    const db = openDatabase(join(tempDir, "yuki.sqlite"));
    applyMigrations(
      db,
      loadMigrations(
        fileURLToPath(new URL("../src/migrations/", import.meta.url)),
      ),
    );
    const store = new Store(db);
    store.run(
      "INSERT INTO task (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      "task-a",
      "Oversized dl",
      "in_progress",
      1000,
      1000,
    );
    const attachments = new Attachments(store, {
      dir: join(tempDir, "attachments"),
    });
    const wire = createWire();
    const events: EventFrame[] = [];
    wire.attachSink(({ frame }) => {
      if (frame.type === "event") {
        events.push(frame);
      }
    });

    const browsers = new TaskBrowsers({
      wire,
      attachments,
      workspace: {
        where: async () =>
          makeBoundCheckout({
            scope: "scope:task-a",
            path: tempDir,
            machineId: "linux-dev",
            local: true,
          }),
      },
      primary: { id: "linux-dev", name: "Linux Dev" },
      dataDir: tempDir,
      warn: () => undefined,
      timer: false,
    });
    cleanups.push(async () => {
      await browsers.dispose();
      wire.dispose();
      db.close();
      rmSync(tempDir, { recursive: true, force: true });
    });

    let discarded = false;
    let notify:
      | ((
          method: DaemonNotificationName,
          params: Record<string, unknown>,
        ) => void)
      | undefined;
    browsers.registerSshNode({
      machineId: "ssh-1",
      label: "BigDL",
      platform: "linux",
      arch: "x64",
      isOnline: () => true,
      request: async (method, params) => {
        if (method === "browser.open") {
          return {
            browserId: "ssh-dl-1",
            mode: "managed",
            profile: { kind: "named", name: "default" },
            startedAt: 1000,
            state: {
              browserId: "ssh-dl-1",
              url: "https://example.com",
              title: "DL",
              loading: false,
              canGoBack: false,
              canGoForward: false,
              control: "idle",
              secretTaint: false,
              consoleErrorCount: 0,
              viewport: BROWSER_DEFAULT_VIEWPORT,
              viewerCount: 0,
              updatedAt: 1000,
            },
          } as never;
        }
        if (method === "browser.command") {
          const cmd = (params as ParamsOf<"browser.command">).command;
          if (cmd.kind === "readDownload") {
            return {
              kind: "downloadChunk",
              downloadId: cmd.downloadId,
              dataBase64: "",
              totalBytes: MAX_ATTACHMENT_BYTES + 1,
              eof: false,
            } as never;
          }
          if (cmd.kind === "discardDownload") {
            discarded = true;
            return {
              kind: "action",
              state: {
                browserId: "ssh-dl-1",
                url: "https://example.com",
                title: "DL",
                loading: false,
                canGoBack: false,
                canGoForward: false,
                control: "idle",
                secretTaint: false,
                consoleErrorCount: 0,
                viewport: BROWSER_DEFAULT_VIEWPORT,
                viewerCount: 0,
                updatedAt: 1001,
              },
              effects: {
                urlChanged: false,
                url: "https://example.com",
                title: "DL",
                newConsoleErrors: [],
                dialogsHandled: [],
                openedTabIds: [],
              },
            } as never;
          }
        }
        return { closed: true } as never;
      },
      onNotification: (handler) => {
        notify = handler;
        return () => {
          notify = undefined;
        };
      },
    });

    const opened = await browsers.open("task-a", undefined, { node: "BigDL" });
    wire.subscribe(1, browserEventTarget(opened.browser.browserId));
    notify?.("browser.download", {
      browserId: opened.browser.browserId,
      downloadId: "huge-1",
      filename: "huge.iso",
      state: "completed",
      totalBytes: MAX_ATTACHMENT_BYTES + 1,
    });

    const failedEv = await waitFor(
      () =>
        events.find(
          (ev) =>
            ev.name === "download" &&
            (ev.data as WorkspaceBrowserDownloadEvent).state === "failed",
        )?.data as WorkspaceBrowserDownloadEvent | undefined,
    );
    expect(failedEv.message).toMatch(/exceeds maximum relay size/iu);
    expect(discarded).toBe(true);
  });
});

/* ---------------------------------- Chain 2: SSH Node Scenario A + B */

describe("Chain 2 — SshBrowsers <-> BrowserNodeRegistry <-> TaskBrowsers <-> yuki-browser MCP", () => {
  it("auto-registers online SSH nodes, defaults SSH workspaces to their own machine, routes Linux Agent to MacBook-Pro-96, and evicts on disconnect", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "yuki-w3-chain2-"));
    const wire = createWire();
    const events: EventFrame[] = [];
    wire.attachSink(({ frame }) => {
      if (frame.type === "event") {
        events.push(frame);
      }
    });

    const sshRecords: SshHostRecord[] = [
      {
        id: "host-linux-ssh",
        machineId: "m-ssh-linux",
        label: "linux-worker",
        configHost: "linux-worker",
        host: "10.0.0.10",
        port: 22,
        username: "dev",
        identityFile: "",
        proxyCommand: "",
        jumpHost: "",
        source: "manual",
        createdAt: 1000,
        updatedAt: 1000,
        lastTest: null,
      },
      {
        id: "host-mac-96",
        machineId: "m-mac-96",
        label: "MacBook-Pro-96",
        configHost: "MacBook-Pro-96",
        host: "10.0.0.96",
        port: 22,
        username: "zzy",
        identityFile: "",
        proxyCommand: "",
        jumpHost: "",
        source: "ssh-config",
        createdAt: 1000,
        updatedAt: 1000,
        lastTest: null,
      },
    ];

    const programs = new Map<string, RemoteProgram>();
    const changeListeners = new Set<(machineId: string) => void>();
    const watchers = new Map<
      string,
      Set<(method: string, params: Record<string, unknown>) => void>
    >();
    const openedPayloads: {
      machineId: string;
      params: ParamsOf<"browser.open">;
    }[] = [];

    const makeProgram = (
      machineId: string,
      platform: string,
      arch: string,
    ): RemoteProgram => {
      let tabSeq = 0;
      const hello: Hello = {
        name: "@yuki/remote",
        version: "0.1.0",
        protocol: 1,
        oar: "0.157.0",
        node: "24.22.3",
        execPath: "/usr/bin/node",
        bundle: "/remote/yuki-remote.cjs",
        sha256: `sha-${machineId}`,
        platform,
        arch,
        libc: null,
        pid: 1234,
        capabilities: [...REQUIRED_REMOTE_BROWSER_CAPABILITIES],
        runtimes: [],
        loginShell: {
          status: "ok",
          shell: "/bin/zsh",
          ms: 10,
          timedOut: false,
          pathSegments: 4,
        },
        idleMs: 60_000,
        unattendedMs: 60_000,
        retainBytes: 1024 * 1024,
        home: "/Users/zzy",
        own: {},
      };
      return {
        hello,
        request: async <M extends MethodName>(
          method: M,
          params: ParamsOf<M>,
        ): Promise<ReplyOf<M>> => {
          if (method === "browser.open") {
            const p = params as ParamsOf<"browser.open">;
            openedPayloads.push({ machineId, params: p });
            tabSeq += 1;
            const browserId = `${machineId}-tab-${tabSeq}`;
            return {
              browserId,
              mode: p.mode ?? "managed",
              profile:
                p.profile?.kind === "incognito"
                  ? { kind: "incognito" }
                  : { kind: "named", name: p.profile?.name ?? "default" },
              startedAt: 2000,
              state: {
                browserId,
                url: p.url ?? "about:blank",
                title: `On ${machineId}`,
                loading: false,
                canGoBack: false,
                canGoForward: false,
                control: "idle",
                secretTaint: false,
                consoleErrorCount: 0,
                viewport: p.viewport ?? BROWSER_DEFAULT_VIEWPORT,
                viewerCount: 0,
                updatedAt: 2000,
              },
            } as ReplyOf<M>;
          }
          if (method === "browser.command") {
            const p = params as ParamsOf<"browser.command">;
            if (p.command.kind === "snapshot") {
              return {
                kind: "snapshot",
                tree: '- button "Mac Login" [ref=@e1]',
                refCount: 1,
                truncated: false,
                delta: false,
                url: "https://corp.internal",
                title: `On ${machineId}`,
              } as ReplyOf<M>;
            }
            if (p.command.kind === "navigate") {
              return {
                kind: "action",
                state: {
                  browserId: p.browserId,
                  url: p.command.url,
                  title: "Corp Portal",
                  loading: false,
                  canGoBack: true,
                  canGoForward: false,
                  control: "idle",
                  secretTaint: false,
                  consoleErrorCount: 0,
                  viewport: BROWSER_DEFAULT_VIEWPORT,
                  viewerCount: 0,
                  updatedAt: 2001,
                },
                effects: {
                  urlChanged: true,
                  url: p.command.url,
                  title: "Corp Portal",
                  newConsoleErrors: [],
                  dialogsHandled: [],
                  openedTabIds: [],
                },
              } as ReplyOf<M>;
            }
          }
          if (method === "browser.close") {
            return { closed: true } as ReplyOf<M>;
          }
          throw new Error(`Unexpected RPC ${method}`);
        },
      } as unknown as RemoteProgram;
    };

    const sshHosts: SshBrowserHostsPort = {
      list: () => sshRecords,
      byMachine: (machineId) =>
        sshRecords.find((r) => r.machineId === machineId),
      machineView: (record) => ({
        id: record.machineId,
        name: record.label,
        status: programs.has(record.machineId) ? "online" : "offline",
        platform: programs.get(record.machineId)?.hello.platform ?? null,
      }),
      program: (machineId) => programs.get(machineId) ?? null,
      watch: (machineId, handler) => {
        let set = watchers.get(machineId);
        if (!set) {
          set = new Set();
          watchers.set(machineId, set);
        }
        set.add(handler);
        return () => {
          set?.delete(handler);
        };
      },
      onChange: (handler) => {
        changeListeners.add(handler);
        return () => {
          changeListeners.delete(handler);
        };
      },
    };

    const emitSshChange = (machineId: string) => {
      for (const fn of [...changeListeners]) {
        fn(machineId);
      }
    };

    // Start with both SSH hosts online.
    programs.set("m-ssh-linux", makeProgram("m-ssh-linux", "linux", "x64"));
    programs.set("m-mac-96", makeProgram("m-mac-96", "darwin", "arm64"));

    const browsers = new TaskBrowsers({
      wire,
      workspace: {
        where: async (owner: Owner): Promise<BoundCheckout> => {
          if (owner === "task-local") {
            return makeBoundCheckout({
              scope: "scope:local",
              path: "/linux/dev/repo",
              machineId: "primary-linux",
              local: true,
            });
          }
          if (owner === "task-ssh-linux") {
            return makeBoundCheckout({
              scope: "scope:ssh-linux",
              path: "/remote/linux/repo",
              machineId: "m-ssh-linux",
              local: false,
            });
          }
          throw new Refusal("no_workspace", "missing");
        },
      },
      primary: { id: "primary-linux", name: "Linux Dev" },
      dataDir: tempDir,
      warn: () => undefined,
      timer: false,
    });
    const offSsh = attachSshBrowserNodes(sshHosts, browsers);
    cleanups.push(async () => {
      offSsh();
      await browsers.dispose();
      wire.dispose();
      rmSync(tempDir, { recursive: true, force: true });
    });

    // Scenario A on SSH Linux workspace: default node is `ssh:m-ssh-linux`, and `workspaceRoot` IS forwarded.
    const sshNodes = await browsers.nodes("task-ssh-linux", undefined);
    expect(sshNodes.defaultNodeId).toBe("ssh:m-ssh-linux");
    const sshDefaultTab = await browsers.open("task-ssh-linux", undefined, {
      url: "http://127.0.0.1:3000",
    });
    expect(sshDefaultTab.browser.nodeId).toBe("ssh:m-ssh-linux");
    expect(openedPayloads.at(-1)?.params.workspaceRoot).toBe(
      "/remote/linux/repo",
    );

    // Scenario B from Linux Host Worker via `yuki-browser` MCP:
    // Explicitly selects `MacBook-Pro-96` by name in attach mode on loopback port 9222!
    const workerTools = new Map(
      browserMcpTools({
        browsers,
        owner: () => "task-local",
        agentLabel: () => "Worker",
        isLeader: () => false,
      }).map((tool) => [tool.name, tool]),
    );
    const listedNodes = parseMcpJson(
      await invokeTool(workerTools, "browser_nodes", {}),
    );
    expect(listedNodes.defaultNodeId).toBe("host:primary-linux");
    const nodeIds = (listedNodes.nodes as { nodeId: string }[]).map(
      (n) => n.nodeId,
    );
    expect(nodeIds).toContain("ssh:m-mac-96");

    const macOpen = parseMcpJson(
      await invokeTool(workerTools, "browser_open", {
        node: "MacBook-Pro-96",
        mode: "attach",
        attachPort: 9222,
        url: "https://corp.internal",
      }),
    );
    const macBrowser = macOpen.browser as {
      browserId: string;
      nodeId: string;
      mode: string;
    };
    expect(macBrowser.nodeId).toBe("ssh:m-mac-96");
    expect(macBrowser.mode).toBe("attach");
    // Cross-machine open MUST NOT leak Linux workspaceRoot to Mac!
    expect(openedPayloads.at(-1)?.params.workspaceRoot).toBeUndefined();

    // Cross-machine upload is hard-refused.
    const uploadAttempt = await invokeTool(workerTools, "browser_upload", {
      browserId: macBrowser.browserId,
      ref: "@e1",
      paths: ["/linux/dev/repo/file.txt"],
    });
    expect(uploadAttempt.isError).toBe(true);
    expect(parseMcpJson(uploadAttempt).error).toBe("browser_policy_denied");

    // Navigate & snapshot transparently route over SSH to MacBook-Pro-96.
    const snap = parseMcpJson(
      await invokeTool(workerTools, "browser_snapshot", {
        browserId: macBrowser.browserId,
      }),
    );
    expect(snap.tree).toContain("Mac Login");

    // Leader session remains strictly denied.
    const leaderTools = new Map(
      browserMcpTools({
        browsers,
        owner: () => "task-local",
        isLeader: () => true,
      }).map((tool) => [tool.name, tool]),
    );
    const leaderRes = await invokeTool(leaderTools, "browser_nodes", {});
    expect(leaderRes.isError).toBe(true);
    expect(parseMcpJson(leaderRes).error).toBe("browser_policy_denied");

    // Disconnect MacBook-Pro-96 -> auto-evicts node and emits `closed(node_disconnected)`.
    wire.subscribe(5, browserEventTarget(macBrowser.browserId));
    programs.delete("m-mac-96");
    emitSshChange("m-mac-96");

    const closedEv = events.find(
      (ev) =>
        ev.target === browserEventTarget(macBrowser.browserId) &&
        ev.name === "closed",
    );
    expect(closedEv?.data).toMatchObject({
      kind: "closed",
      browserId: macBrowser.browserId,
      reason: "node_disconnected",
    });
    const afterDisconnectNodes = await browsers.nodes("task-local", undefined);
    expect(
      afterDisconnectNodes.nodes.some((n) => n.nodeId === "ssh:m-mac-96"),
    ).toBe(false);
  });
});

/* ---------------- Chain 3: Desktop Client /ws Reverse Registration */

describe("Chain 3 — Desktop client /ws reverse registration (NAT traversal Scenario B)", () => {
  it("runs local BrowserHostCompanion over stdio <-> browserHost.* wire ops <-> yuki-browser MCP, relays ack-gated frames, enforces EMBRACE, and cleans up on toggle-off", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "yuki-w3-chain3-"));
    const wire = createWire();
    const cdp = new RichFakeCdpServer();
    const browsers = new TaskBrowsers({
      wire,
      workspace: {
        where: async () =>
          makeBoundCheckout({
            scope: "scope:nat",
            path: join(tempDir, "ws"),
            machineId: "linux-host",
            local: true,
          }),
      },
      primary: { id: "linux-host", name: "Linux Host" },
      dataDir: tempDir,
      warn: () => undefined,
      timer: false,
    });
    const offOps = registerBrowserOps(wire, browsers);

    const clientSocketId = 42;
    const viewerSocketId = 99;
    const viewerFrames: EventFrame[] = [];
    const companionStdin = new PassThrough();
    const companionStdout = new PassThrough();
    let registeredNodeId: string | undefined;

    wire.attachSink(({ frame, socketId }) => {
      if (frame.type !== "event") {
        return;
      }
      if (
        socketId === clientSocketId &&
        frame.name === BROWSER_HOST_COMMAND_EVENT_NAME
      ) {
        if (companionStdin.writableEnded || companionStdin.destroyed) {
          return;
        }
        const payload = frame.data as BrowserHostCommandEvent;
        companionStdin.write(
          `${JSON.stringify({
            type: "command",
            commandId: payload.commandId,
            command: payload.command,
          })}\n`,
        );
        return;
      }
      if (socketId === viewerSocketId || socketId === undefined) {
        viewerFrames.push(frame);
      }
    });

    // Boot real stdio companion loop backed by Fake CDP and deterministic browser probe.
    let probeCalls = 0;
    const companionDone = runBrowserCompanionStdio({
      dataDir: tempDir,
      label: "MacBook-NAT",
      defaultMode: "managed",
      platform: "darwin",
      arch: "arm64",
      input: companionStdin,
      output: companionStdout,
      probeEnvironment: async () => {
        probeCalls += 1;
        return {
          ok: true,
          platform: "darwin",
          executablePath:
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          source: "system",
          version: "Chrome 134.0.0.0",
          issues: [],
        };
      },
      createLocalEngine: ({ mode, attachPort, onEvent }) =>
        new BrowserEngine({
          mode,
          ...(mode === "attach"
            ? { attach: { target: attachPort ?? 9222 } }
            : { managed: { dataDir: tempDir } }),
          socketFactory: cdp.connect,
          launchManaged: cdp.launchManaged,
          onEvent: (ev: EngineEvent) => {
            onEvent(ev);
          },
        }),
    });

    let stdoutBuffer = "";
    const readyPromise = new Promise<BrowserHostArgs["register"]>((resolve) => {
      companionStdout.on("data", (chunk: Buffer) => {
        stdoutBuffer += chunk.toString("utf8");
        const lines = stdoutBuffer.split("\n");
        stdoutBuffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) {
            continue;
          }
          const msg = JSON.parse(line) as CompanionOutboundFrame;
          if (msg.type === "ready") {
            resolve(msg.registration);
          } else if (msg.type === "result" && registeredNodeId !== undefined) {
            const reply: BrowserHostArgs["reply"] = msg.ok
              ? {
                  kind: "result",
                  nodeId: registeredNodeId,
                  commandId: msg.commandId,
                  ok: true,
                  result: msg.result,
                }
              : {
                  kind: "result",
                  nodeId: registeredNodeId,
                  commandId: msg.commandId,
                  ok: false,
                  error: msg.error,
                };
            void wire.dispatch(
              {
                op: "call",
                target: "browserHost",
                action: "reply",
                requestId: `res-${msg.commandId}`,
                args: reply as unknown as Record<string, unknown>,
              },
              { socketId: clientSocketId, reply: () => undefined },
            );
          } else if (msg.type === "event" && registeredNodeId !== undefined) {
            void wire.dispatch(
              {
                op: "call",
                target: "browserHost",
                action: "reply",
                requestId: `ev-${Date.now()}`,
                args: {
                  kind: "event",
                  nodeId: registeredNodeId,
                  event: msg.event,
                },
              },
              { socketId: clientSocketId, reply: () => undefined },
            );
          }
        }
      });
    });

    cleanups.push(async () => {
      offOps();
      await browsers.dispose();
      wire.dispose();
      if (!companionStdin.writableEnded && !companionStdin.destroyed) {
        companionStdin.end();
      }
      await companionDone;
      rmSync(tempDir, { recursive: true, force: true });
    });

    // Desktop client explicitly registers over `/ws` wire op `browserHost.register`.
    const registration = await readyPromise;
    expect(probeCalls).toBe(1);
    const regOutcome = await wire.dispatch(
      {
        op: "call",
        target: "browserHost",
        action: "register",
        requestId: "reg-1",
        args: registration as unknown as Record<string, unknown>,
      },
      { socketId: clientSocketId, reply: () => undefined },
    );
    expect(regOutcome.result).toBeDefined();
    const regResult = regOutcome.result as BrowserHostResults["register"];
    registeredNodeId = regResult.nodeId;
    wire.subscribe(clientSocketId, regResult.commandTarget);

    // Remote Linux Host Agent opens & drives the NAT'd desktop client via `yuki-browser` MCP!
    const tools = new Map(
      browserMcpTools({
        browsers,
        owner: () => "task-nat",
        agentLabel: () => "Worker",
        isLeader: () => false,
      }).map((tool) => [tool.name, tool]),
    );
    const openRes = parseMcpJson(
      await invokeTool(tools, "browser_open", {
        node: "client",
        url: "https://internal.company.local",
      }),
    );
    const tab = openRes.browser as { browserId: string; nodeKind: string };
    expect(tab.nodeKind).toBe("client");
    expect(cdp.launchedManaged).toBe(1);

    // EMBRACE guardrails on reverse client node: file:// URL and upload are blocked.
    const badNav = await invokeTool(tools, "browser_navigate", {
      browserId: tab.browserId,
      url: "file:///etc/passwd",
    });
    expect(badNav.isError).toBe(true);
    expect(parseMcpJson(badNav).error).toBe("browser_policy_denied");

    const badUpload = await invokeTool(tools, "browser_upload", {
      browserId: tab.browserId,
      ref: "@e1",
      paths: [join(tempDir, "ws", "secret.txt")],
    });
    expect(badUpload.isError).toBe(true);
    expect(parseMcpJson(badUpload).error).toBe("browser_policy_denied");

    // Viewer attaches and receives ack-gated JPEG frame pushed back through `browserHost.reply`!
    wire.subscribe(viewerSocketId, browserEventTarget(tab.browserId));
    const attached = await browsers.attach("task-nat", undefined, {
      browserId: tab.browserId,
      viewerId: "viewer-remote",
      viewport: BROWSER_DEFAULT_VIEWPORT,
      socketId: viewerSocketId,
    });
    expect(attached.ackWindow).toBe(1);
    expect(attached.maxFrameBytes).toBeLessThanOrEqual(BROWSER_MAX_FRAME_BYTES);

    const clientSessionId = expectPresent(cdp.sessionIds()[0]);
    cdp.emitSessionEvent(clientSessionId, "Page.screencastFrame", {
      data: makeJpegBase64(64),
      sessionId: 1,
      metadata: { deviceWidth: 1280, deviceHeight: 800, timestamp: 100 },
    });
    const receivedFrame = await waitFor(() =>
      viewerFrames.find(
        (ev) =>
          ev.target === browserEventTarget(tab.browserId) &&
          ev.name === "frame",
      ),
    );
    expect(receivedFrame.data).toMatchObject({
      kind: "frame",
      browserId: tab.browserId,
      viewerId: "viewer-remote",
      seq: 1,
    });
    await browsers.frameAck(
      "task-nat",
      undefined,
      tab.browserId,
      "viewer-remote",
      1,
    );

    // Toggle OFF: desktop client unregisters & sends `shutdown` -> node evicted, tab closed, Chromium reaped!
    await wire.dispatch(
      {
        op: "call",
        target: "browserHost",
        action: "unregister",
        requestId: "unreg-1",
        args: { nodeId: registeredNodeId, reason: "user_disabled" },
      },
      { socketId: clientSocketId, reply: () => undefined },
    );
    companionStdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
    await companionDone;

    expect(cdp.closedManaged).toBe(1);
    const nodesAfter = await browsers.nodes("task-nat", undefined);
    expect(
      nodesAfter.nodes.some((node) => node.nodeId === registeredNodeId),
    ).toBe(false);
    expect(
      viewerFrames.some(
        (ev) =>
          ev.target === browserEventTarget(tab.browserId) &&
          ev.name === "closed" &&
          (ev.data as { reason?: string }).reason === "node_disconnected",
      ),
    ).toBe(true);
  });
});
