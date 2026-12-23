import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BrowserTab,
  buildAriaSnapshot,
  CdpConnection,
  CdpSession,
  isBrowserEngineError,
  parseRawAxNodes,
} from "../src/index";
import { FakeCdpServer } from "./fake-cdp";

afterEach(() => {
  vi.useRealTimers();
});

const SAMPLE_AX_TREE = [
  {
    nodeId: "1",
    ignored: false,
    role: { type: "role", value: "RootWebArea" },
    name: { type: "computedString", value: "Demo App" },
    childIds: ["2", "3", "4", "5", "6"],
  },
  {
    nodeId: "2",
    ignored: true,
    role: { type: "role", value: "generic" },
    name: { type: "computedString", value: "" },
    childIds: [],
  },
  {
    nodeId: "3",
    ignored: false,
    role: { type: "role", value: "heading" },
    name: { type: "computedString", value: "Sign In" },
    properties: [{ name: "level", value: { type: "integer", value: 1 } }],
    childIds: [],
  },
  {
    nodeId: "4",
    ignored: false,
    role: { type: "role", value: "generic" },
    name: { type: "computedString", value: "" },
    childIds: ["7"],
  },
  {
    nodeId: "7",
    ignored: false,
    role: { type: "role", value: "textbox" },
    name: { type: "computedString", value: "Email" },
    value: { type: "string", value: "alice@example.com" },
    backendDOMNodeId: 101,
    childIds: [],
  },
  {
    nodeId: "5",
    ignored: false,
    role: { type: "role", value: "button" },
    name: { type: "computedString", value: "Submit" },
    backendDOMNodeId: 102,
    childIds: [],
  },
  {
    nodeId: "6",
    ignored: false,
    role: { type: "role", value: "link" },
    name: { type: "computedString", value: "Forgot password" },
    backendDOMNodeId: 103,
    childIds: [],
  },
];

describe("ARIA YAML snapshot, @eN refs, budgets, and delta mode", () => {
  it("formats compact YAML with @eN refs, supports interactive-only and delta diffs", () => {
    const nodes = parseRawAxNodes(SAMPLE_AX_TREE);
    const full = buildAriaSnapshot(nodes);
    expect(full.isDelta).toBe(false);
    expect(full.truncated).toBe(false);
    expect(full.refs.map((r) => [r.ref, r.backendDOMNodeId])).toEqual([
      ["@e1", 101],
      ["@e2", 102],
      ["@e3", 103],
    ]);
    expect(full.yaml).toContain('heading "Sign In" [level=1]');
    expect(full.yaml).toContain(
      'textbox "Email" [ref=@e1 value="alice@example.com"]',
    );
    expect(full.yaml).toContain('button "Submit" [ref=@e2]');

    const interactive = buildAriaSnapshot(nodes, { interactive: true });
    expect(interactive.yaml).not.toContain("heading");
    expect(interactive.refs).toHaveLength(3);

    // Unchanged delta
    const unchanged = buildAriaSnapshot(
      nodes,
      { delta: true },
      { previousLines: full.lines },
    );
    expect(unchanged.isDelta).toBe(true);
    expect(unchanged.changed).toBe(false);
    expect(unchanged.yaml).toBe("(no changes)");

    // Changed delta
    const updatedTree = parseRawAxNodes([
      ...SAMPLE_AX_TREE.slice(0, 5),
      {
        nodeId: "5",
        ignored: false,
        role: { type: "role", value: "button" },
        name: { type: "computedString", value: "Signed In" },
        backendDOMNodeId: 102,
        childIds: [],
      },
      SAMPLE_AX_TREE[6],
    ]);
    const diff = buildAriaSnapshot(
      updatedTree,
      { delta: true },
      { previousLines: full.lines },
    );
    expect(diff.isDelta).toBe(true);
    expect(diff.changed).toBe(true);
    expect(diff.yaml).toContain('-   - button "Submit" [ref=@e2]');
    expect(diff.yaml).toContain('+   - button "Signed In" [ref=@e2]');
  });

  it("enforces maxRefs and maxChars budgets", () => {
    const nodes = parseRawAxNodes(SAMPLE_AX_TREE);
    const limitedRefs = buildAriaSnapshot(nodes, { maxRefs: 2 });
    expect(limitedRefs.truncated).toBe(true);
    expect(limitedRefs.refs).toHaveLength(2);

    const limitedChars = buildAriaSnapshot(nodes, { maxChars: 128 });
    expect(limitedChars.truncated).toBe(true);
    expect(limitedChars.charCount).toBeLessThanOrEqual(128);
  });
});

describe("BrowserTab security, ring buffers, effects, and input", () => {
  it("keeps 200-item console & 500-item sanitized network buffers, caps effects errors at 5, and enforces secretTaint", async () => {
    const server = new FakeCdpServer();
    let currentUrl = "https://start.test/";
    let currentTitle = "Start";

    server.onCommand("Page.getNavigationHistory", () => ({
      currentIndex: 0,
      entries: [{ id: 1, url: currentUrl, title: currentTitle }],
    }));
    server.onCommand("Page.navigate", (call) => {
      const targetUrl =
        typeof call.params?.url === "string" ? call.params.url : currentUrl;
      currentUrl = targetUrl;
      currentTitle = "Next Page";
      // Emit 7 console errors during navigation to verify 5-error cap in effects
      for (let i = 1; i <= 7; i += 1) {
        server.emitEvent(
          "Runtime.consoleAPICalled",
          {
            type: "error",
            args: [{ type: "string", value: `err-${String(i)}` }],
          },
          "sess-tab",
        );
      }
      server.emitEvent("Page.loadEventFired", {}, "sess-tab");
      return { frameId: "main" };
    });
    server.onCommand("Network.getResponseBody", () => ({
      body: '{"secret":"token"}',
      base64Encoded: false,
    }));
    server.onCommand("Runtime.evaluate", () => ({
      result: { type: "number", value: 42 },
    }));

    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "sess-tab");
    const tab = new BrowserTab({
      tabId: "tab_1",
      targetId: "tgt_1",
      scope: "default",
      contextKey: "default",
      session,
      defaultViewport: { width: 1280, height: 800, dpr: 1 },
      allowedUploadRoots: [],
    });
    await tab.initialize();

    // Anti-fingerprinting: never auto-attaches cross-origin iframes with Runtime.enable
    expect(server.calls.some((c) => c.method === "Target.setAutoAttach")).toBe(
      false,
    );

    // Navigate & check structured result.effects
    const nav = await tab.navigate("https://next.test/home");
    expect(nav.effects.urlChanged).toBe(true);
    expect(nav.effects.url).toBe("https://next.test/home");
    expect(nav.effects.title).toBe("Next Page");
    expect(nav.effects.newConsoleErrors).toEqual([
      "err-1",
      "err-2",
      "err-3",
      "err-4",
      "err-5",
    ]);

    // Console ring buffer caps at 200
    for (let i = 0; i < 250; i += 1) {
      server.emitEvent(
        "Runtime.consoleAPICalled",
        { type: "log", args: [{ type: "string", value: `msg-${String(i)}` }] },
        "sess-tab",
      );
    }
    const allLogs = tab.console();
    expect(allLogs).toHaveLength(200);
    expect(allLogs.at(-1)?.text).toBe("msg-249");

    // Network ring buffer caps at 500 and strips sensitive headers
    for (let i = 0; i < 520; i += 1) {
      server.emitEvent(
        "Network.requestWillBeSent",
        {
          requestId: `req-${String(i)}`,
          request: {
            url: `https://api.test/item/${String(i)}`,
            method: "GET",
            headers: {
              Authorization: "Bearer super-secret",
              Cookie: "session=abc",
              "Proxy-Authorization": "Basic xyz",
              "X-Safe": "ok",
            },
          },
        },
        "sess-tab",
      );
      server.emitEvent(
        "Network.responseReceived",
        {
          requestId: `req-${String(i)}`,
          response: {
            status: 200,
            statusText: "OK",
            mimeType: "application/json",
            headers: {
              "Set-Cookie": "sid=secret",
              "Content-Type": "application/json",
            },
          },
        },
        "sess-tab",
      );
    }
    const netEntries = await tab.network();
    expect(netEntries).toHaveLength(500);
    const lastNet = netEntries.at(-1);
    expect(lastNet?.requestId).toBe("req-519");
    expect(lastNet?.requestHeaders).toEqual({ "X-Safe": "ok" });
    expect(lastNet?.responseHeaders).toEqual({
      "Content-Type": "application/json",
    });

    // Enable secretTaint: evaluate, console, network(includeBody), and networkBody are hard-blocked!
    tab.setSecretTaint(true);
    await expect(tab.evaluate("1 + 1")).rejects.toSatisfy((error: unknown) =>
      isBrowserEngineError(error, "SECRET_TAINT_BLOCKED"),
    );
    expect(() => tab.console()).toThrow(/secretTaint/u);
    await expect(tab.network({ includeBody: true })).rejects.toSatisfy(
      (error: unknown) => isBrowserEngineError(error, "SECRET_TAINT_BLOCKED"),
    );
    await expect(tab.networkBody("req-519")).rejects.toSatisfy(
      (error: unknown) => isBrowserEngineError(error, "SECRET_TAINT_BLOCKED"),
    );

    // Disabling secretTaint restores access
    tab.setSecretTaint(false);
    const evalAfter = await tab.evaluate("1 + 1");
    expect(evalAfter.value).toBe(42);
    const bodyAfter = await tab.networkBody("req-519");
    expect(bodyAfter.body).toBe('{"secret":"token"}');

    // Human takeover blocks agent write actions while allowing human input
    tab.setController("human");
    await expect(tab.click({ x: 10, y: 10 })).rejects.toSatisfy(
      (error: unknown) => isBrowserEngineError(error, "HUMAN_IN_CONTROL"),
    );
    await tab.dispatchHumanInput({ kind: "insertText", text: "你好" });
    expect(
      server.calls.some(
        (c) => c.method === "Input.insertText" && c.params?.text === "你好",
      ),
    ).toBe(true);

    tab.dispose();
    conn.close();
  });

  it("caps wait() timeout at 30 seconds", async () => {
    vi.useFakeTimers();
    let fakeNow = 1000;

    const server = new FakeCdpServer();
    server.onCommand("Page.getNavigationHistory", () => ({
      currentIndex: 0,
      entries: [{ id: 1, url: "https://example.test/", title: "Ex" }],
    }));
    server.onCommand("Runtime.evaluate", () => ({
      result: { type: "boolean", value: false },
    }));

    const conn = new CdpConnection(server.createSocket());
    const session = new CdpSession(conn, "sess-wait");
    const tab = new BrowserTab({
      tabId: "tab_wait",
      targetId: "tgt_wait",
      scope: "default",
      contextKey: "default",
      session,
      defaultViewport: { width: 1280, height: 800, dpr: 1 },
      allowedUploadRoots: [],
      now: () => fakeNow,
    });
    await tab.initialize();

    let caughtError: unknown = null;
    const waitTask = (async () => {
      try {
        await tab.wait({ text: "never appears", timeoutMs: 90_000 });
      } catch (error: unknown) {
        caughtError = error;
      }
    })();

    // Advance 30_000ms in steps: should time out at the 30s ceiling, NOT 90s!
    for (let step = 0; step < 305; step += 1) {
      fakeNow += 100;
      await vi.advanceTimersByTimeAsync(100);
    }

    await waitTask;
    expect(isBrowserEngineError(caughtError, "WAIT_TIMEOUT")).toBe(true);

    tab.dispose();
    conn.close();
  });
});
