import { expectPresent } from "../../../test/expect-present";
import {
  BROWSER_MAX_DPR,
  BROWSER_MAX_VIEWPORT_DIMENSION,
  BROWSER_MAX_VIEWPORT_PHYSICAL_PIXELS,
  BROWSER_MIN_DPR,
  BROWSER_MIN_VIEWPORT_DIMENSION,
  fitsBrowserViewport,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { expect, test } from "nsh/test";
import { browserPlayerDocument } from "../src/pages/chat/browser-player-document";
import {
  browserEndedText,
  browserNodeBadgeText,
  browserProblem,
  browserTabDisplayTitle,
  clampBrowserViewport,
  isExternalOpenableUrl,
  isWorkspaceBrowserClosedEvent,
  isWorkspaceBrowserDialogEvent,
  isWorkspaceBrowserFrameEvent,
  isWorkspaceBrowserStateEvent,
  normalizeBrowserUrl,
  parseBrowserPlayerMessage,
} from "../src/pages/chat/browser-session";

test("normalizeBrowserUrl enforces EMBRACE URL allowlist and normalizes bare hosts", () => {
  expect(normalizeBrowserUrl("https://github.com/zzy7517/Yuki")).toBe(
    "https://github.com/zzy7517/Yuki",
  );
  expect(normalizeBrowserUrl("http://127.0.0.1:3000/app")).toBe(
    "http://127.0.0.1:3000/app",
  );
  expect(normalizeBrowserUrl("about:blank")).toBe("about:blank");
  expect(normalizeBrowserUrl("localhost:5173/dashboard")).toBe(
    "http://localhost:5173/dashboard",
  );
  expect(normalizeBrowserUrl("127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
  expect(normalizeBrowserUrl("[::1]:3000")).toBe("http://[::1]:3000");
  expect(normalizeBrowserUrl("example.com/docs")).toBe(
    "https://example.com/docs",
  );
  expect(normalizeBrowserUrl("example.com:8443/app")).toBe(
    "https://example.com:8443/app",
  );

  // Disallowed schemes must be rejected outright, never rewritten to https://...
  expect(normalizeBrowserUrl("file:///etc/passwd")).toBeNull();
  expect(normalizeBrowserUrl("chrome://settings")).toBeNull();
  expect(normalizeBrowserUrl("javascript:alert(1)")).toBeNull();
  expect(normalizeBrowserUrl("javascript:123")).toBeNull();
  expect(normalizeBrowserUrl("data:text/html,<h1>x</h1>")).toBeNull();
  expect(normalizeBrowserUrl("https://user:pass@example.com")).toBeNull();
  expect(normalizeBrowserUrl("   ")).toBeNull();
  expect(normalizeBrowserUrl("https://example.com/\nb")).toBeNull();

  expect(isExternalOpenableUrl("https://example.com")).toBe(true);
  expect(isExternalOpenableUrl("about:blank")).toBe(false);
  expect(isExternalOpenableUrl("file:///tmp/a")).toBe(false);
});

test("clampBrowserViewport keeps geometry and physical pixel budget within wire limits", () => {
  const normal = clampBrowserViewport({ width: 1280.4, height: 799.6, dpr: 2 });
  expect(normal).toEqual({ width: 1280, height: 800, dpr: 2 });
  expect(fitsBrowserViewport(expectPresent(normal))).toBe(true);

  const clampedSmall = clampBrowserViewport({
    width: 10,
    height: 20,
    dpr: 0.1,
  });
  expect(clampedSmall).toEqual({
    width: BROWSER_MIN_VIEWPORT_DIMENSION,
    height: BROWSER_MIN_VIEWPORT_DIMENSION,
    dpr: BROWSER_MIN_DPR,
  });

  // Oversized 4096x4096 @ dpr=4 exceeds 16M physical pixels and must scale dpr down.
  const clampedHuge = clampBrowserViewport({
    width: 9000,
    height: 9000,
    dpr: 8,
  });
  expect(clampedHuge).not.toBeNull();
  expect(expectPresent(clampedHuge).width).toBe(BROWSER_MAX_VIEWPORT_DIMENSION);
  expect(expectPresent(clampedHuge).height).toBe(
    BROWSER_MAX_VIEWPORT_DIMENSION,
  );
  expect(expectPresent(clampedHuge).dpr).toBeLessThanOrEqual(BROWSER_MAX_DPR);
  expect(
    expectPresent(clampedHuge).width *
      expectPresent(clampedHuge).dpr *
      expectPresent(clampedHuge).height *
      expectPresent(clampedHuge).dpr,
  ).toBeLessThanOrEqual(BROWSER_MAX_VIEWPORT_PHYSICAL_PIXELS);
  expect(fitsBrowserViewport(expectPresent(clampedHuge))).toBe(true);

  expect(clampBrowserViewport({ width: Number.NaN, height: 800 })).toBeNull();
  expect(
    clampBrowserViewport({ width: 800, height: Number.POSITIVE_INFINITY }),
  ).toBeNull();
});

test("parseBrowserPlayerMessage authenticates token and validates bridge payloads", () => {
  const token = "0123456789abcdef0123456789abcdef";

  // Wrong or missing token is always dropped.
  expect(
    parseBrowserPlayerMessage(
      JSON.stringify({ token: "wrong", kind: "ack", seq: 1 }),
      token,
    ),
  ).toBeNull();
  expect(
    parseBrowserPlayerMessage(JSON.stringify({ kind: "ack", seq: 1 }), token),
  ).toBeNull();
  expect(parseBrowserPlayerMessage("not json", token)).toBeNull();

  // Valid ready, ack, resize, mouse, wheel, key, IME insertText, clipboard.
  expect(
    parseBrowserPlayerMessage(
      JSON.stringify({
        token,
        kind: "ready",
        width: 1024,
        height: 768,
        dpr: 2,
      }),
      token,
    ),
  ).toEqual({ kind: "ready", viewport: { width: 1024, height: 768, dpr: 2 } });

  expect(
    parseBrowserPlayerMessage(
      JSON.stringify({ token, kind: "ack", seq: 42 }),
      token,
    ),
  ).toEqual({ kind: "ack", seq: 42 });
  expect(
    parseBrowserPlayerMessage(
      JSON.stringify({ token, kind: "ack", seq: -1 }),
      token,
    ),
  ).toBeNull();

  expect(
    parseBrowserPlayerMessage(
      JSON.stringify({
        token,
        kind: "input",
        event: {
          kind: "mouse",
          action: "down",
          x: 120.4,
          y: 240.6,
          button: "left",
          clickCount: 2,
          modifiers: { shift: true },
        },
      }),
      token,
    ),
  ).toEqual({
    kind: "input",
    event: {
      kind: "mouse",
      action: "down",
      x: 120,
      y: 241,
      button: "left",
      clickCount: 2,
      modifiers: { shift: true },
    },
  });

  expect(
    parseBrowserPlayerMessage(
      JSON.stringify({
        token,
        kind: "input",
        event: { kind: "insertText", text: "你好世界" },
      }),
      token,
    ),
  ).toEqual({
    kind: "input",
    event: { kind: "insertText", text: "你好世界" },
  });

  expect(
    parseBrowserPlayerMessage(
      JSON.stringify({
        token,
        kind: "input",
        event: { kind: "clipboard", action: "paste", text: "hello" },
      }),
      token,
    ),
  ).toEqual({
    kind: "input",
    event: { kind: "clipboard", action: "paste", text: "hello" },
  });

  // Malformed input events are dropped.
  expect(
    parseBrowserPlayerMessage(
      JSON.stringify({
        token,
        kind: "input",
        event: { kind: "insertText", text: "" },
      }),
      token,
    ),
  ).toBeNull();
  expect(
    parseBrowserPlayerMessage(
      JSON.stringify({
        token,
        kind: "input",
        event: { kind: "unknown" },
      }),
      token,
    ),
  ).toBeNull();
});

test("browserPlayerDocument enforces strict CSP with zero external script origins and includes IME + canvas pipeline", () => {
  const token = "deadbeef0123456789abcdef01234567";
  const html = browserPlayerDocument(token);

  expect(html).toContain("default-src 'none'");
  expect(html).toContain("connect-src 'none'");
  expect(html).toContain("frame-src 'none'");
  expect(html).toContain("object-src 'none'");
  expect(html).toContain("script-src 'unsafe-inline'");
  expect(html).not.toContain("https://");
  expect(html).not.toContain("http://");
  expect(html).toContain(JSON.stringify(token));
  expect(html).toContain('<canvas id="canvas"');
  expect(html).toContain('<textarea id="ime"');
  expect(html).toContain("createImageBitmap");
  expect(html).toContain("compositionend");
  expect(html).toContain("ResizeObserver");
  expect(html).toContain('send({ kind: "ack", seq })');
});

test("display helpers, wire guards, and error formatters cover browser states cleanly", () => {
  expect(
    browserTabDisplayTitle({ title: "Yuki Docs", url: "https://yuki.dev" }, 1),
  ).toBe("Yuki Docs");
  expect(
    browserTabDisplayTitle({ title: "", url: "http://localhost:3000/app" }, 1),
  ).toBe("localhost:3000");
  expect(
    browserTabDisplayTitle({ title: "", url: "about:blank" }, 2),
  ).toContain("2");

  expect(
    browserNodeBadgeText({
      nodeKind: "host",
      nodeLabel: "dev",
      mode: "managed",
    }),
  ).toContain("dev");
  expect(
    browserNodeBadgeText({
      nodeKind: "client",
      nodeLabel: "MacBook-Pro-96",
      mode: "managed",
    }),
  ).toBe("MacBook-Pro-96");

  expect(
    isWorkspaceBrowserFrameEvent({
      kind: "frame",
      browserId: "b1",
      viewerId: "v1",
      seq: 1,
      jpegBase64: "/9j/4AAQ",
      width: 1280,
      height: 800,
      timestamp: 1,
    }),
  ).toBe(true);
  expect(isWorkspaceBrowserFrameEvent({ kind: "frame", seq: -1 })).toBe(false);

  expect(
    isWorkspaceBrowserStateEvent({
      kind: "state",
      state: {
        browserId: "b1",
        url: "https://example.com",
        title: "Example",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        consoleErrorCount: 0,
        viewport: { width: 1280, height: 800, dpr: 1 },
        viewerCount: 1,
        updatedAt: 1,
        control: "idle",
        secretTaint: false,
      },
    }),
  ).toBe(true);

  expect(
    isWorkspaceBrowserDialogEvent({
      kind: "dialog",
      browserId: "b1",
      dialogId: "d1",
      dialogType: "confirm",
      message: "Continue?",
    }),
  ).toBe(true);
  expect(
    isWorkspaceBrowserClosedEvent({
      kind: "closed",
      browserId: "b1",
      reason: "idle_timeout",
    }),
  ).toBe(true);

  expect(
    browserProblem(
      new WireError("server", "denied", { code: "browser_policy_denied" }),
    ),
  ).toBeTruthy();
  expect(browserEndedText({ reason: "idle_timeout" })).toBeTruthy();
  expect(browserEndedText({ reason: "gone" })).toBeTruthy();
});
