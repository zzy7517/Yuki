import { expect, test } from "nsh/test";
import { connectionMessages } from "../src/i18n/messages/connection";
import {
  localHostDetail,
  LocalHostError,
} from "../src/pages/connection/local-host";
import {
  connectionMode,
  localHostFailure,
  shouldShowLoadingSkeleton,
} from "../src/pages/connection/mode";
import { scannerDocument } from "../src/pages/connection/scanner-document";

test("connectionMode selects local startup, pairing, or the Web site", () => {
  expect(connectionMode("macos")).toBe("desktop-local");
  expect(connectionMode("windows")).toBe("desktop-local");
  expect(connectionMode("ios")).toBe("mobile-pair");
  expect(connectionMode("android")).toBe("mobile-pair");
  expect(connectionMode("web")).toBe("web");
});

test("localHostFailure maps LocalHostError kinds and generic errors", () => {
  expect(localHostFailure(new LocalHostError("checksum", "bad")).kind).toBe(
    "checksum",
  );
  expect(localHostFailure(new LocalHostError("offline", "net")).kind).toBe(
    "offline",
  );
  expect(localHostFailure(new LocalHostError("interrupted", "net")).kind).toBe(
    "offline",
  );
  expect(localHostFailure(new LocalHostError("start", "boom")).kind).toBe(
    "local",
  );
  expect(localHostFailure(new Error("generic")).kind).toBe("local");
});

test("local host details retain the bootstrap exception and native process code", () => {
  const detail =
    "supervisor.mjs: exit 1\nError [ERR_MODULE_NOT_FOUND]: missing host/src/store";
  expect(localHostDetail(new LocalHostError("start", detail))).toBe(detail);
  expect(localHostDetail({ code: "EPERM" })).toBe("EPERM");
  expect(localHostDetail({ code: "EACCES", message: "yuki-bootstrap" })).toBe(
    "EACCES: yuki-bootstrap",
  );
});

test("shouldShowLoadingSkeleton holds skeleton during desktop auto-start, deep-link pairing, mobile resume, and web load", () => {
  const base = {
    userConnecting: false,
    startingLocal: false,
    resolvingOffer: false,
    hasLocalStartFailure: false,
    hasAddress: false,
    failures: 0,
    hasConnected: false,
  };

  expect(shouldShowLoadingSkeleton({ ...base, startingLocal: true })).toBe(
    true,
  );
  expect(shouldShowLoadingSkeleton({ ...base, hasAddress: true })).toBe(true);
  expect(
    shouldShowLoadingSkeleton({
      ...base,
      hasLocalStartFailure: true,
      hasAddress: false,
    }),
  ).toBe(false);
  expect(
    shouldShowLoadingSkeleton({ ...base, hasAddress: true, failures: 1 }),
  ).toBe(false);
  expect(
    shouldShowLoadingSkeleton({
      ...base,
      hasAddress: true,
      hasConnected: true,
    }),
  ).toBe(false);

  expect(shouldShowLoadingSkeleton(base)).toBe(false);
  expect(shouldShowLoadingSkeleton({ ...base, resolvingOffer: true })).toBe(
    true,
  );
  expect(
    shouldShowLoadingSkeleton({
      ...base,
      hasAddress: true,
      userConnecting: true,
    }),
  ).toBe(false);
});

test("scannerDocument distinguishes local and Devbox codes and escapes HTML", () => {
  const defaultHtml = scannerDocument("/*jsqr*/", {
    title: connectionMessages.connectScanComputerCode[0],
    hint: connectionMessages.connectScannerPathHint[0],
    close: "Close",
  });
  expect(defaultHtml).toContain("Settings → Remote access");
  expect(defaultHtml).toContain("Settings → Machines → ⋯ → Pair phone");

  const localizedHtml = scannerDocument("/*jsqr*/", {
    title: connectionMessages.connectScanComputerCode[1],
    hint: connectionMessages.connectScannerPathHint[1],
    close: "关闭",
  });
  expect(localizedHtml).toContain("<strong>扫描电脑上的二维码</strong>");
  expect(localizedHtml).toContain("设置 → 手机远程连接");
  expect(localizedHtml).toContain("设置 → 机器 → ⋯ → 配对手机");
  expect(localizedHtml).toContain('<button type="button">关闭</button>');

  const escaped = scannerDocument("/*jsqr*/", {
    title: '<script>alert("x")</script>',
    hint: "A & B",
    close: "X",
  });
  expect(escaped).toContain(
    "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;",
  );
  expect(escaped).toContain("A &amp; B");
});
