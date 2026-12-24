import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertEvaluateSize,
  assertNotSecretTainted,
  buildManagedLaunchArgs,
  buildProxyArgs,
  clampWaitTimeoutMs,
  discoverChromeExecutable,
  isBrowserEngineError,
  MANDATORY_PROXY_BYPASS_LIST,
  MAX_EVALUATE_BYTES,
  MAX_WAIT_TIMEOUT_MS,
  parseKeyChord,
  parseLoopbackAttachTarget,
  probeBrowserEnvironment,
  resolveAttachEndpoint,
  resolveKeyDefinition,
  resolveProfileDirectory,
  stripSensitiveHeaders,
  validateNavigationUrl,
  validateUploadPaths,
} from "../src/index";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "yuki-browser-sec-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("EMBRACE security guardrails", () => {
  it("allows http, https, and about:blank while hard-blocking file:// and chrome://", () => {
    expect(validateNavigationUrl("https://example.com/path?a=1")).toBe(
      "https://example.com/path?a=1",
    );
    expect(validateNavigationUrl("http://127.0.0.1:3000")).toBe(
      "http://127.0.0.1:3000/",
    );
    expect(validateNavigationUrl("about:blank")).toBe("about:blank");

    for (const blocked of [
      "file:///etc/passwd",
      "chrome://settings",
      "chrome-extension://abcdef/popup.html",
      "devtools://devtools/bundled/inspector.html",
      ["javascript", "alert(1)"].join(":"),
      "data:text/html,<h1>hi</h1>",
      "ftp://example.com/file",
      "",
      "not-a-valid-url",
    ]) {
      try {
        validateNavigationUrl(blocked);
        expect.unreachable(`Expected "${blocked}" to be blocked`);
      } catch (error: unknown) {
        expect(isBrowserEngineError(error, "URL_BLOCKED")).toBe(true);
      }
    }
  });

  it("enforces loopback-only Chrome attach endpoints", () => {
    expect(parseLoopbackAttachTarget(9222)).toEqual({
      kind: "http",
      url: "http://127.0.0.1:9222",
    });
    expect(parseLoopbackAttachTarget("9222")).toEqual({
      kind: "http",
      url: "http://127.0.0.1:9222",
    });
    expect(parseLoopbackAttachTarget("http://localhost:9222/")).toEqual({
      kind: "http",
      url: "http://localhost:9222",
    });
    expect(parseLoopbackAttachTarget("http://[::1]:9222")).toEqual({
      kind: "http",
      url: "http://[::1]:9222",
    });
    expect(
      parseLoopbackAttachTarget("ws://127.0.0.1:9222/devtools/browser/abc"),
    ).toEqual({
      kind: "ws",
      url: "ws://127.0.0.1:9222/devtools/browser/abc",
    });

    for (const bad of [
      0,
      70_000,
      "http://127.0.0.1:0",
      "http://127.0.0.1:9222/foo?a=1",
      "http://192.168.1.10:9222",
      "http://0.0.0.0:9222",
      "ws://evil.example.com:9222/devtools/browser/x",
      "http://user:pass@127.0.0.1:9222",
      "https://127.0.0.1:9222",
    ]) {
      try {
        parseLoopbackAttachTarget(bad);
        expect.unreachable(`Expected "${String(bad)}" to be rejected`);
      } catch (error: unknown) {
        expect(isBrowserEngineError(error, "ATTACH_INVALID_TARGET")).toBe(true);
      }
    }
  });

  it("enforces redirect: 'error' and rejects non-loopback WebSocket URLs from /json/version", async () => {
    let observedRedirect: string | undefined = undefined;
    const okEndpoint = await resolveAttachEndpoint(
      { target: 9222 },
      async (_url, init) => {
        observedRedirect = init?.redirect;
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              Browser: "Chrome/134.0",
              webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/id1",
            }),
        };
      },
    );
    expect(observedRedirect).toBe("error");
    expect(okEndpoint).toEqual({
      wsUrl: "ws://127.0.0.1:9222/devtools/browser/id1",
      browserVersion: "Chrome/134.0",
    });

    await expect(
      resolveAttachEndpoint({ target: 9222 }, async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            webSocketDebuggerUrl: "ws://10.0.0.5:9222/devtools/browser/hijack",
          }),
      })),
    ).rejects.toSatisfy((error: unknown) =>
      isBrowserEngineError(error, "ATTACH_INVALID_TARGET"),
    );
  });

  it("enforces canonical realpath containment for upload paths (including symlink escape)", async () => {
    const base = await makeTempDir();
    const workspace = join(base, "workspace");
    const outside = join(base, "outside");
    await mkdir(join(workspace, "nested"), { recursive: true });
    await mkdir(outside, { recursive: true });

    const insideFile = join(workspace, "nested", "report.txt");
    const outsideFile = join(outside, "secret.txt");
    await writeFile(insideFile, "hello");
    await writeFile(outsideFile, "top-secret");

    const escapingLink = join(workspace, "escape-link.txt");
    await symlink(outsideFile, escapingLink);

    const valid = await validateUploadPaths([insideFile], [workspace]);
    expect(valid).toHaveLength(1);
    expect(valid[0]).toContain("report.txt");

    // Workspace-relative paths resolve against allowedRoots (never process.cwd())
    const validRel = await validateUploadPaths(
      ["nested/report.txt"],
      [workspace],
    );
    expect(validRel).toEqual(valid);

    // Rejects relative traversal escaping workspace root
    await expect(
      validateUploadPaths(["../outside/secret.txt"], [workspace]),
    ).rejects.toSatisfy((error: unknown) =>
      isBrowserEngineError(error, "UPLOAD_PATH_BLOCKED"),
    );

    // Rejects symlink escaping workspace root
    await expect(
      validateUploadPaths([escapingLink], [workspace]),
    ).rejects.toSatisfy((error: unknown) =>
      isBrowserEngineError(error, "UPLOAD_PATH_BLOCKED"),
    );

    // Rejects .. traversal outside workspace root
    await expect(
      validateUploadPaths(
        [join(workspace, "..", "outside", "secret.txt")],
        [workspace],
      ),
    ).rejects.toSatisfy((error: unknown) =>
      isBrowserEngineError(error, "UPLOAD_PATH_BLOCKED"),
    );

    // Rejects directories
    await expect(
      validateUploadPaths([join(workspace, "nested")], [workspace]),
    ).rejects.toSatisfy((error: unknown) =>
      isBrowserEngineError(error, "UPLOAD_PATH_BLOCKED"),
    );

    // Fails closed when no roots or non-existent root configured
    await expect(validateUploadPaths([insideFile], [])).rejects.toSatisfy(
      (error: unknown) => isBrowserEngineError(error, "UPLOAD_PATH_BLOCKED"),
    );
    await expect(
      validateUploadPaths([insideFile], [join(base, "missing-root")]),
    ).rejects.toSatisfy((error: unknown) =>
      isBrowserEngineError(error, "UPLOAD_PATH_BLOCKED"),
    );
  });

  it("strips authorization, cookie, set-cookie, and proxy-authorization headers case-insensitively", () => {
    const sanitized = stripSensitiveHeaders({
      Authorization: "Bearer secret",
      cookie: "sid=123",
      "Set-Cookie": "sid=456; HttpOnly",
      "Proxy-Authorization": "Basic abc",
      "Content-Type": "application/json",
      "X-Trace-Id": "trace-99",
    });
    expect(sanitized).toEqual({
      "Content-Type": "application/json",
      "X-Trace-Id": "trace-99",
    });
  });

  it("enforces evaluate size limit, wait timeout cap, and secretTaint guard", () => {
    expect(() => {
      assertEvaluateSize("x".repeat(MAX_EVALUATE_BYTES));
    }).not.toThrow();
    expect(() => {
      assertEvaluateSize("x".repeat(MAX_EVALUATE_BYTES + 1));
    }).toThrow(/64 KiB/u);

    expect(clampWaitTimeoutMs(60_000)).toBe(MAX_WAIT_TIMEOUT_MS);
    expect(clampWaitTimeoutMs(2500)).toBe(2500);
    expect(() => clampWaitTimeoutMs(0)).toThrow();

    expect(() => {
      assertNotSecretTainted(false, "evaluate");
    }).not.toThrow();
    expect(() => {
      assertNotSecretTainted(true, "evaluate");
    }).toThrow(/secretTaint/u);
    expect(() => {
      assertNotSecretTainted(true, "console");
    }).toThrow(/secretTaint/u);
    expect(() => {
      assertNotSecretTainted(true, "networkBody");
    }).toThrow(/secretTaint/u);
  });
});

describe("Chromium discovery, launch args, and doctor diagnostics", () => {
  it("discovers Chromium in priority order across Linux, macOS, and Windows", async () => {
    // 1. YUKI_CHROME_PATH beats system and managed
    const envHit = discoverChromeExecutable({
      platform: "linux",
      env: { YUKI_CHROME_PATH: "/custom/chrome", PATH: "/usr/bin" },
      homeDir: "/home/tester",
      isExecutable: (p) =>
        p === "/custom/chrome" || p === "/usr/bin/google-chrome",
    });
    expect(envHit).toEqual({ executablePath: "/custom/chrome", source: "env" });

    // 2. System Chrome on macOS
    const macHit = discoverChromeExecutable({
      platform: "darwin",
      env: {},
      homeDir: "/Users/tester",
      isExecutable: (p) =>
        p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    });
    expect(macHit).toEqual({
      executablePath:
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      source: "system",
    });

    // 3. System Edge on Windows (mixed-case ProgramFiles + backslash separator)
    const expectedEdgePath = String.raw`C:\Program Files\Microsoft\Edge\Application\msedge.exe`;
    const winHit = discoverChromeExecutable({
      platform: "win32",
      env: { ProgramFiles: String.raw`C:\Program Files` },
      homeDir: String.raw`C:\Users\tester`,
      isExecutable: (p) => p === expectedEdgePath,
      isDirectory: () => false,
    });
    expect(winHit).toEqual({
      executablePath: expectedEdgePath,
      source: "system",
    });

    // 4. Managed fallback under <dataDir>/browsers/, skipping "chrome" directory and reaching macOS depth 6
    const managedMacHit = discoverChromeExecutable({
      platform: "darwin",
      env: {},
      homeDir: "/Users/tester",
      dataDir: "/tmp/yuki-data",
      isExecutable: (p) => p.endsWith("/Google Chrome for Testing"),
      listDirectory: (dir) => {
        const tree: Readonly<Record<string, readonly string[]>> = {
          "/tmp/yuki-data/browsers": ["chrome"],
          "/tmp/yuki-data/browsers/chrome": ["mac_arm-134"],
          "/tmp/yuki-data/browsers/chrome/mac_arm-134": ["chrome-mac-arm64"],
          "/tmp/yuki-data/browsers/chrome/mac_arm-134/chrome-mac-arm64": [
            "Google Chrome for Testing.app",
          ],
          "/tmp/yuki-data/browsers/chrome/mac_arm-134/chrome-mac-arm64/Google Chrome for Testing.app":
            ["Contents"],
          "/tmp/yuki-data/browsers/chrome/mac_arm-134/chrome-mac-arm64/Google Chrome for Testing.app/Contents":
            ["MacOS"],
          "/tmp/yuki-data/browsers/chrome/mac_arm-134/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS":
            ["Google Chrome for Testing"],
        };
        return tree[dir] ?? [];
      },
      isDirectory: (dir) => !dir.endsWith("/Google Chrome for Testing"),
    });
    expect(managedMacHit).toEqual({
      executablePath:
        "/tmp/yuki-data/browsers/chrome/mac_arm-134/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      source: "managed",
    });

    // 5. Real filesystem check: directory named "chromium" is never treated as executable
    const realBase = await makeTempDir();
    const fakeBinDir = join(realBase, "bin");
    await mkdir(join(fakeBinDir, "chromium"), { recursive: true });
    const dirIgnored = discoverChromeExecutable({
      platform: "linux",
      env: { YUKI_CHROME_PATH: join(fakeBinDir, "chromium"), PATH: fakeBinDir },
      homeDir: realBase,
      dataDir: join(realBase, "data"),
    });
    expect(dirIgnored.executablePath).not.toBe(join(fakeBinDir, "chromium"));

    // 6. Strict profile name validation & key chord punctuation handling
    expect(() => resolveProfileDirectory("/tmp/d", ".")).toThrow();
    expect(() => resolveProfileDirectory("/tmp/d", "CON")).toThrow();
    expect(parseKeyChord("Control++")).toEqual({
      definition: {
        key: "+",
        code: "Equal",
        windowsVirtualKeyCode: 187,
        text: "+",
      },
      modifiers: 2,
    });
    expect(resolveKeyDefinition(".").windowsVirtualKeyCode).toBe(190);
    expect(resolveKeyDefinition("-").windowsVirtualKeyCode).toBe(189);
  });

  it("builds managed launch args with --headless=new, anti-throttling, and forced loopback proxy bypass", () => {
    const args = buildManagedLaunchArgs({
      userDataDir: "/tmp/yuki/browser-profiles/default",
      platform: "linux",
      env: {
        http_proxy: "http://127.0.0.1:7890",
        https_proxy: "http://127.0.0.1:7890",
        NO_PROXY: "internal.corp,localhost",
      },
    });
    expect(args).toContain("--headless=new");
    expect(args).toContain("--force-device-scale-factor=2");
    expect(
      buildManagedLaunchArgs({
        userDataDir: "/tmp/yuki",
        platform: "darwin",
        headless: false,
      }),
    ).not.toContain("--force-device-scale-factor=2");
    expect(args).toContain("--remote-debugging-port=0");
    expect(args).toContain("--remote-debugging-address=127.0.0.1");
    expect(args).toContain("--disable-background-timer-throttling");
    expect(args).toContain("--disable-renderer-backgrounding");
    expect(args).toContain("--disable-backgrounding-occluded-windows");
    expect(args).toContain("--proxy-server=http://127.0.0.1:7890");
    expect(args).toContain(
      `--proxy-bypass-list=${MANDATORY_PROXY_BYPASS_LIST};internal.corp`,
    );
    expect(args).not.toContain("--no-sandbox");

    const proxySplit = buildProxyArgs({
      http_proxy: "http://proxy-a:8080",
      https_proxy: "http://proxy-b:8443",
    });
    expect(proxySplit).toEqual([
      "--proxy-server=http=http://proxy-a:8080;https=http://proxy-b:8443",
      `--proxy-bypass-list=${MANDATORY_PROXY_BYPASS_LIST}`,
    ]);
  });

  it("reports missing Chinese fonts and container sandbox hints on Linux in doctor probe", async () => {
    const report = await probeBrowserEnvironment({
      platform: "linux",
      env: { YUKI_CHROME_PATH: "/usr/bin/chromium" },
      isExecutable: (p) => p === "/usr/bin/chromium",
      fileExists: (p) => p === "/.dockerenv",
      readTextFile: () => "0",
      uid: 1000,
      runCommand: async (cmd) => {
        if (cmd === "/usr/bin/chromium") {
          return { exitCode: 0, stdout: "Chromium 134.0.0.0\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    expect(report.ok).toBe(true);
    expect(report.version).toBe("Chromium 134.0.0.0");
    const codes = report.issues.map((issue) => issue.code);
    expect(codes).toContain("MISSING_ZH_FONTS");
    expect(codes).toContain("SANDBOX_HINT");
  });
});
