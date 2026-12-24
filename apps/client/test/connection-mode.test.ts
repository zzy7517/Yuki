import { expect, test } from "nsh/test";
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

test("connectionMode selects desktop-local, mobile-pair, and remote by platform", () => {
  expect(connectionMode({ os: "macos", flatpak: false })).toBe("desktop-local");
  expect(connectionMode({ os: "windows", flatpak: false })).toBe(
    "desktop-local",
  );
  expect(connectionMode({ os: "linux", flatpak: false })).toBe("desktop-local");
  expect(connectionMode({ os: "linux", flatpak: true })).toBe("remote");
  expect(connectionMode({ os: "ios", flatpak: false })).toBe("mobile-pair");
  expect(connectionMode({ os: "android", flatpak: false })).toBe("mobile-pair");
  expect(connectionMode({ os: "web", flatpak: false })).toBe("remote");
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
    mode: "desktop-local" as const,
    os: "macos",
    pageUrl: null,
    forcedConnect: false,
    userConnecting: false,
    startingLocal: false,
    resolvingOffer: false,
    hasLocalStartFailure: false,
    hasAddress: false,
    isRelay: false,
    addressOrigin: undefined,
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

  const mobile = { ...base, mode: "mobile-pair" as const, os: "ios" };
  expect(shouldShowLoadingSkeleton(mobile)).toBe(false);
  expect(shouldShowLoadingSkeleton({ ...mobile, resolvingOffer: true })).toBe(
    true,
  );
  expect(shouldShowLoadingSkeleton({ ...mobile, hasAddress: true })).toBe(true);
  expect(
    shouldShowLoadingSkeleton({
      ...mobile,
      hasAddress: true,
      userConnecting: true,
    }),
  ).toBe(false);
  expect(
    shouldShowLoadingSkeleton({ ...mobile, hasAddress: true, failures: 1 }),
  ).toBe(false);

  const web = {
    ...base,
    mode: "remote" as const,
    os: "web",
    pageUrl: "http://127.0.0.1:8788/chat",
    hasAddress: true,
    addressOrigin: "http://127.0.0.1:8788",
  };
  expect(shouldShowLoadingSkeleton(web)).toBe(true);
  expect(
    shouldShowLoadingSkeleton({
      ...web,
      addressOrigin: "http://192.168.1.5:8788",
    }),
  ).toBe(false);
});

test("scannerDocument renders updated Remote access path and escapes HTML", () => {
  const defaultHtml = scannerDocument("/*jsqr*/");
  expect(defaultHtml).toContain("Settings → Remote access");
  expect(defaultHtml).not.toContain("Settings → Machines → Connect phone");

  const localizedHtml = scannerDocument("/*jsqr*/", {
    title: "扫描电脑上的二维码",
    hint: "设置 → 手机远程连接",
    close: "关闭",
  });
  expect(localizedHtml).toContain("<strong>扫描电脑上的二维码</strong>");
  expect(localizedHtml).toContain("<small>设置 → 手机远程连接</small>");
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
