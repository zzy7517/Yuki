/*
 * Wave 10 (w10-host-cli-web):
 * Standalone Blood Host (`yuki-server host` + `YUKI_HOST_BACKEND=blood`) tests for:
 * 1. Static web serving (`--web-dir`): MIME types, binary assets, HEAD, SPA fallback,
 *    path traversal (`../`, `%2e%2e`, NUL, `\`), and symlink escape containment (Postmortem 086).
 * 2. Auth & `--token-file`: atomic `0600` CSPRNG creation, existing token read, fail-closed on
 *    symlink/directory/short/unreadable token file, non-loopback `--host` fail-closed without token,
 *    Bearer auth, browser `/?token=...` cookie trade, and zero token leaks.
 * 3. CORS & WebSocket Origin enforcement: loopback origins, repeatable `--allow-origin`, preflight
 *    `OPTIONS`, and `403` rejection for foreign origins on `/ws` upgrade and sensitive HTTP routes.
 * 4. `--worktrees-dir` and `/version` + `/ready` + `--ready-file` metadata accuracy.
 * 5. `apps/host/src/main.ts` CLI forwarding (`--host`, `--web-dir`, `--token-file`, `--allow-origin`,
 *    `--worktrees-dir`) and fail-closed rejection for unwired flags (`--devbox`, `--relay`, etc.).
 *
 * Uses isolated temporary directories and loopback TCP only. NEVER touches `~/.yuki`.
 */
import { pluginWorkerArgs } from "./fixtures/blood-plugin-args";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { PROTOCOL_VERSION } from "@yuki/client-wire-proto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import {
  launchStandaloneBloodHost,
  type StandaloneBloodHostHandle,
} from "../src/blood-host-launcher";

const repoRoot = new URL("../../..", import.meta.url).pathname.replace(
  /\/$/u,
  "",
);
const migrationsDir = `${repoRoot}/apps/host/src/migrations`;
const bloodServerBin =
  process.env.YUKI_TEST_SERVER_BIN ??
  `${repoRoot}/native/server/dist/yuki-server`;
const requireBloodBin =
  process.env.YUKI_REQUIRE_BLOOD_BIN === "1" ||
  process.env.YUKI_TEST_SERVER_BIN !== undefined;
const localSqlite350 = "/tmp/yuki-sqlite-3.50.2/libsqlite3.so.0";
const tempBaseDir = process.env.TMPDIR ?? "/tmp";

function resolveTestSqliteLib(): string | undefined {
  const fromEnv = process.env.YUKI_SQLITE_LIB?.trim();
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv;
  }
  return existsSync(localSqlite350) ? localSqlite350 : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeWsData(data: unknown): string {
  if (Buffer.isBuffer(data)) {
    return data.toString("utf8");
  }
  if (Array.isArray(data)) {
    const buffers = data.filter((item): item is Buffer =>
      Buffer.isBuffer(item),
    );
    return Buffer.concat(buffers).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return String(data);
}

/** Sends a raw HTTP/1.1 request over TCP so Node's fetch URL normalizer cannot rewrite `..` or `%00`. */
async function rawHttpRequest(
  port: number,
  rawRequest: string,
): Promise<{ status: number; headers: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => {
      socket.write(rawRequest);
    });
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on("end", () => {
      const full = Buffer.concat(chunks).toString("utf8");
      const split = full.indexOf("\r\n\r\n");
      const headers = split === -1 ? full : full.slice(0, split);
      const body = split === -1 ? "" : full.slice(split + 4);
      const firstLine = headers.split("\r\n")[0] ?? "";
      const match = /^HTTP\/1\.\d (\d{3})/u.exec(firstLine);
      resolve({
        status: match === null ? 0 : Number(match[1]),
        headers,
        body,
      });
    });
    socket.on("error", reject);
  });
}

async function openWsHandshake(
  url: string,
  headers: Record<string, string> = {},
): Promise<
  { status: 101; hello: Record<string, unknown> } | { status: number }
> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, handshakeTimeout: 5000 });
    let settled = false;
    const finish = (
      val: { status: 101; hello: Record<string, unknown> } | { status: number },
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(val);
    };
    ws.once("open", () => {
      ws.send(
        JSON.stringify({ op: "hello", protocolVersion: PROTOCOL_VERSION }),
      );
    });
    ws.on("message", (data) => {
      const parsed: unknown = JSON.parse(decodeWsData(data));
      if (isRecord(parsed) && parsed.type === "hello") {
        ws.close();
        finish({ status: 101, hello: parsed });
      }
    });
    ws.on("unexpected-response", (_req, res) => {
      ws.terminate();
      finish({ status: res.statusCode ?? 0 });
    });
    ws.once("error", (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

const tempDirs: string[] = [];
const handles: StandaloneBloodHostHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tempBaseDir, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (handles.length > 0) {
    const handle = handles.pop();
    if (handle !== undefined) {
      await handle.stop().catch(() => undefined);
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe.skipIf(process.platform === "win32")(
  "N7 CLI forwarding via main.ts (YUKI_HOST_BACKEND=blood)",
  () => {
    it("forwards --host, --web-dir, --token-file, repeatable --allow-origin, and --worktrees-dir without loading Node Host", () => {
      const dir = makeTempDir("yuki-n7-cli-fwd-");
      const webDir = join(dir, "web");
      const tokenFile = join(dir, "access-token");
      const worktreesDir = join(dir, "wt");
      mkdirSync(webDir, { recursive: true });
      const bin = join(dir, "fake-server");
      writeFileSync(bin, '#!/bin/sh\nprintf "%s\\n" "$@"\nexit 42\n', {
        mode: 0o700,
      });
      const guard = join(dir, "guard.mjs");
      writeFileSync(
        guard,
        `import { registerHooks } from "node:module";
        registerHooks({resolve(name, context, next) {
          if (name.startsWith("@yuki/runtimes") || name === "./host") throw Error("loaded Node Host");
          return next(name, context);
        }});`,
      );
      const run = (...args: string[]): ReturnType<typeof spawnSync> =>
        spawnSync(
          process.execPath,
          [
            "--import",
            "tsx",
            "--import",
            guard,
            "src/main.ts",
            "--data-dir",
            dir,
            "--port",
            "9876",
            ...args,
          ],
          {
            cwd: join(repoRoot, "apps/host"),
            timeout: 5000,
            env: {
              HOME: dir,
              YUKI_HOST_BACKEND: "blood",
              YUKI_BLOOD_SERVER_BIN: bin,
            },
          },
        );

      const forwarded = run(
        "--host",
        "0.0.0.0",
        "--web-dir",
        webDir,
        "--token-file",
        tokenFile,
        "--allow-origin",
        "https://alpha.example",
        "--allow-origin",
        "https://beta.example:8443",
        "--worktrees-dir",
        worktreesDir,
      );
      expect(forwarded.status, forwarded.stderr.toString()).toBe(42);
      expect(forwarded.stdout.toString().trim().split("\n")).toEqual([
        "host",
        "--data-dir",
        dir,
        "--port",
        "9876",
        "--host",
        "0.0.0.0",
        "--web-dir",
        webDir,
        "--token-file",
        tokenFile,
        "--allow-origin",
        "https://alpha.example",
        "--allow-origin",
        "https://beta.example:8443",
        "--worktrees-dir",
        worktreesDir,
        "--checkout",
        repoRoot,
        pluginWorkerArgs[0],
        pluginWorkerArgs[1],
        "--plugin-arg",
        "--import",
        "--plugin-arg",
        guard,
        ...pluginWorkerArgs.slice(2),
      ]);

      // Forwards `--devbox`, `--relay`, and `--relay-join-secret` directly to Blood Host.
      const withRelayDevbox = run(
        "--devbox",
        "--relay",
        "wss://relay.example",
        "--relay-join-secret",
        "secret",
      );
      expect(withRelayDevbox.status, withRelayDevbox.stderr.toString()).toBe(
        42,
      );
      const rdArgs = withRelayDevbox.stdout.toString().trim().split("\n");
      expect(rdArgs).toContain("--devbox");
      expect(rdArgs).toContain("--relay");
      expect(rdArgs).toContain("wss://relay.example");
      expect(rdArgs).toContain("--relay-join-secret");
      expect(rdArgs).toContain("secret");

      // Wave 12: `--checkout` and `--dev` are cleanly forwarded to Blood Host.
      const checkoutRes = run("--checkout", dir, "--dev");
      expect(checkoutRes.status, checkoutRes.stderr.toString()).toBe(42);
      const coArgs = checkoutRes.stdout.toString().trim().split("\n");
      expect(coArgs).toContain("--checkout");
      expect(coArgs).toContain(dir);
      expect(coArgs).toContain("--dev");
    });
  },
);

const hasBloodBin = existsSync(bloodServerBin);
const liveDescribe =
  process.platform !== "win32" && (hasBloodBin || requireBloodBin)
    ? describe
    : describe.skip;

liveDescribe(
  "N7 Standalone Blood Host — Static Web, Token File, Non-Loopback & CORS/Origin",
  () => {
    it("serves static assets with MIME types, binary integrity, HEAD, SPA fallback, and blocks traversal + symlink escapes", async () => {
      const root = makeTempDir("yuki-n7-web-");
      const dataDir = join(root, "data");
      const webDir = join(root, "web");
      const outsideDir = join(root, "outside");
      const customWorktrees = join(root, "custom-worktrees");
      mkdirSync(join(webDir, "assets"), { recursive: true });
      mkdirSync(join(webDir, "nested"), { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      const pngBytes = Buffer.from("89504e470d0a1a0a0000000dfffe807f", "hex");
      const wasmBytes = Buffer.from("0061736d01000000", "hex");
      const woff2Bytes = Buffer.from("774f46320001ff", "hex");

      writeFileSync(
        join(webDir, "index.html"),
        "<!doctype html><html><body>yuki-spa</body></html>",
      );
      writeFileSync(join(webDir, "manifest.webmanifest"), '{"name":"Yuki"}');
      writeFileSync(join(webDir, "assets", "app.js"), "console.log('yuki');");
      writeFileSync(join(webDir, "assets", "style.css"), "body{margin:0}");
      writeFileSync(join(webDir, "assets", "data.json"), '{"ok":true}');
      writeFileSync(
        join(webDir, "assets", "icon.svg"),
        "<svg xmlns='http://www.w3.org/2000/svg'/>",
      );
      writeFileSync(join(webDir, "assets", "logo.png"), pngBytes);
      writeFileSync(join(webDir, "assets", "font.woff2"), woff2Bytes);
      writeFileSync(join(webDir, "assets", "engine.wasm"), wasmBytes);
      writeFileSync(join(outsideDir, "secret.txt"), "TOP-SECRET-OUTSIDE");

      // Symlink escapes (file, extensionless file, parent directory, dangling) + safe internal symlink.
      symlinkSync(join(outsideDir, "secret.txt"), join(webDir, "escape.txt"));
      symlinkSync(
        join(outsideDir, "secret.txt"),
        join(webDir, "escape-no-ext"),
      );
      symlinkSync(outsideDir, join(webDir, "dir-link"));
      symlinkSync(
        join(outsideDir, "does-not-exist"),
        join(webDir, "dangling-link"),
      );
      symlinkSync(
        "../assets/data.json",
        join(webDir, "nested", "internal.json"),
      );

      const host = await launchStandaloneBloodHost({
        dataDir,
        migrationsDir,
        webDir,
        worktreesDir: customWorktrees,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      handles.push(host);

      // Metadata in /version, /ready, and --ready-file.
      const versionResp = await fetch(`${host.baseUrl}/version`);
      const versionJson: unknown = await versionResp.json();
      expect(versionJson).toMatchObject({
        name: "yuki",
        engine: "blood",
        host: "127.0.0.1",
        webDirEnabled: true,
        worktreesDir: customWorktrees,
      });
      const readyResp = await fetch(`${host.baseUrl}/ready`);
      const readyJson: unknown = await readyResp.json();
      expect(readyJson).toMatchObject({
        ready: true,
        host: "127.0.0.1",
        webDirEnabled: true,
        worktreesDir: customWorktrees,
        authRequired: false,
      });
      // Worktrees dir is not eagerly created when untouched.
      expect(existsSync(customWorktrees)).toBe(false);

      // Root HTML + nosniff.
      const rootRes = await fetch(`${host.baseUrl}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      expect(rootRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(await rootRes.text()).toContain("yuki-spa");

      // Asset MIME types & exact binary bytes.
      const jsRes = await fetch(`${host.baseUrl}/assets/app.js`);
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers.get("content-type")).toBe(
        "application/javascript; charset=utf-8",
      );
      expect(jsRes.headers.get("x-content-type-options")).toBe("nosniff");

      const cssRes = await fetch(`${host.baseUrl}/assets/style.css`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get("content-type")).toBe(
        "text/css; charset=utf-8",
      );

      const jsonRes = await fetch(`${host.baseUrl}/assets/data.json`);
      expect(jsonRes.status).toBe(200);
      expect(jsonRes.headers.get("content-type")).toBe(
        "application/json; charset=utf-8",
      );

      const svgRes = await fetch(`${host.baseUrl}/assets/icon.svg`);
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");

      const pngRes = await fetch(`${host.baseUrl}/assets/logo.png`);
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await pngRes.arrayBuffer())).toEqual(pngBytes);

      const woffRes = await fetch(`${host.baseUrl}/assets/font.woff2`);
      expect(woffRes.status).toBe(200);
      expect(woffRes.headers.get("content-type")).toBe("font/woff2");
      expect(Buffer.from(await woffRes.arrayBuffer())).toEqual(woff2Bytes);

      const wasmRes = await fetch(`${host.baseUrl}/assets/engine.wasm`);
      expect(wasmRes.status).toBe(200);
      expect(wasmRes.headers.get("content-type")).toBe("application/wasm");
      expect(Buffer.from(await wasmRes.arrayBuffer())).toEqual(wasmBytes);

      // HEAD returns headers + Content-Length without body.
      const headPng = await fetch(`${host.baseUrl}/assets/logo.png`, {
        method: "HEAD",
      });
      expect(headPng.status).toBe(200);
      expect(headPng.headers.get("content-type")).toBe("image/png");
      expect(headPng.headers.get("content-length")).toBe(
        String(pngBytes.length),
      );
      expect(headPng.headers.get("x-content-type-options")).toBe("nosniff");
      const headBuf = await headPng.arrayBuffer();
      expect(headBuf.byteLength).toBe(0);

      // SPA fallback ONLY for extensionless routes; missing .js/.css/API return 404.
      const spaRoute = await fetch(`${host.baseUrl}/projects/p1/chats/c1`);
      expect(spaRoute.status).toBe(200);
      expect(spaRoute.headers.get("content-type")).toBe(
        "text/html; charset=utf-8",
      );
      expect(await spaRoute.text()).toContain("yuki-spa");

      const missingJs = await fetch(`${host.baseUrl}/assets/missing.js`);
      expect(missingJs.status).toBe(404);
      const missingCss = await fetch(`${host.baseUrl}/assets/missing.css`);
      expect(missingCss.status).toBe(404);
      const missingApi = await fetch(`${host.baseUrl}/api/v1/nonexistent`);
      expect(missingApi.status).toBe(404);
      expect(missingApi.headers.get("content-type")).toContain(
        "application/json",
      );

      // Safe internal symlink inside web-dir works.
      const internalLink = await fetch(`${host.baseUrl}/nested/internal.json`);
      expect(internalLink.status).toBe(200);
      expect(await internalLink.text()).toBe('{"ok":true}');

      // Path traversal, percent-encoded .., NUL byte, backslash -> 403.
      for (const badPath of [
        "/../outside/secret.txt",
        "/assets/../../outside/secret.txt",
        "/%2e%2e/outside/secret.txt",
        "/index.html%00.txt",
        String.raw`/..\outside\secret.txt`,
      ]) {
        const res = await rawHttpRequest(
          host.port,
          `GET ${badPath} HTTP/1.1\r\nHost: 127.0.0.1:${String(host.port)}\r\nConnection: close\r\n\r\n`,
        );
        expect(res.status, badPath).toBe(403);
        expect(res.body).not.toContain("TOP-SECRET-OUTSIDE");
      }

      // Symlink escapes (direct file, extensionless, parent dir symlink, dangling) -> 403.
      for (const escapePath of [
        "/escape.txt",
        "/escape-no-ext",
        "/dir-link/secret.txt",
        "/dir-link/extensionless",
        "/dangling-link",
      ]) {
        const res = await fetch(`${host.baseUrl}${escapePath}`);
        const text = await res.text();
        expect(res.status, escapePath).toBe(403);
        expect(text).not.toContain("TOP-SECRET-OUTSIDE");
        expect(text).not.toContain("yuki-spa");
      }
    });

    it("enforces non-loopback fail-closed without token and supports --token-file atomic 0600 create, read, reject symlink/dir/short, Bearer + cookie auth", async () => {
      const root = makeTempDir("yuki-n7-token-");
      const dataDirNoTok = join(root, "data-notok");

      // 1. Non-loopback bind without --auth-token or --token-file auto-creates <dataDir>/access-token (0600) and enforces auth (M-014).
      const autoHost = await launchStandaloneBloodHost({
        dataDir: dataDirNoTok,
        migrationsDir,
        host: "0.0.0.0",
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
        readyTimeoutMs: 5000,
      });
      handles.push(autoHost);
      const autoTokenFile = join(dataDirNoTok, "access-token");
      expect(existsSync(autoTokenFile)).toBe(true);
      expect(statSync(autoTokenFile).mode & 0o777).toBe(0o600);
      const autoVerRes = await fetch(`${autoHost.baseUrl}/version`);
      expect(autoVerRes.status).toBe(401);
      await autoHost.stop();

      // 2. Non-loopback bind WITH missing --token-file creates 256-bit CSPRNG hex token atomically with mode 0600.
      const dataDirCreate = join(root, "data-create");
      const webDir = join(root, "web");
      mkdirSync(webDir, { recursive: true });
      writeFileSync(join(webDir, "index.html"), "<html>protected-app</html>");
      writeFileSync(join(webDir, "manifest.webmanifest"), '{"name":"Yuki"}');
      const createdTokenFile = join(root, "secrets", "access-token");

      const host1 = await launchStandaloneBloodHost({
        dataDir: dataDirCreate,
        migrationsDir,
        host: "0.0.0.0",
        webDir,
        tokenFile: createdTokenFile,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      handles.push(host1);

      expect(existsSync(createdTokenFile)).toBe(true);
      expect(statSync(createdTokenFile).mode & 0o777).toBe(0o600);
      const generatedToken = readFileSync(createdTokenFile, "utf8").trim();
      expect(generatedToken).toMatch(/^[0-9a-f]{64}$/u);

      // Token must NEVER appear in stderr, ready-file, /version, or /ready.
      expect(host1.stderr()).not.toContain(generatedToken);
      expect(readFileSync(host1.readyFile, "utf8")).not.toContain(
        generatedToken,
      );

      // /up and /manifest.webmanifest stay public; /, /version, /ws fail closed 401.
      const upRes = await fetch(`${host1.baseUrl}/up`);
      expect(upRes.status).toBe(200);
      const manifestRes = await fetch(`${host1.baseUrl}/manifest.webmanifest`);
      expect(manifestRes.status).toBe(200);
      const unauthRoot = await fetch(`${host1.baseUrl}/`);
      expect(unauthRoot.status).toBe(401);
      const unauthVersion = await fetch(`${host1.baseUrl}/version`);
      expect(unauthVersion.status).toBe(401);
      expect(await openWsHandshake(host1.wsUrl)).toEqual({ status: 401 });

      // Bearer token succeeds on HTTP + WS.
      const verRes = await fetch(`${host1.baseUrl}/version`, {
        headers: { authorization: `Bearer ${generatedToken}` },
      });
      expect(verRes.status).toBe(200);
      const verText = await verRes.text();
      expect(verText).not.toContain(generatedToken);
      expect(JSON.parse(verText)).toMatchObject({
        host: "0.0.0.0",
        webDirEnabled: true,
      });

      const wsOk = await openWsHandshake(host1.wsUrl, {
        authorization: `Bearer ${generatedToken}`,
      });
      expect(wsOk.status).toBe(101);

      // Browser /?token=... trades token for HttpOnly SameSite=Strict cookie (43-char base64url matching access.ts, never raw token).
      const wrongTrade = await fetch(`${host1.baseUrl}/?token=wrong-token`, {
        redirect: "manual",
      });
      expect(wrongTrade.status).toBe(401);
      expect(
        await openWsHandshake(`${host1.wsUrl}?token=${generatedToken}`),
      ).toEqual({ status: 401 });

      // Duplicate ?token=<T>&token=<T> MUST strip EVERY token param from Location (zero secret leak).
      const trade = await fetch(
        `${host1.baseUrl}/chats?tab=1&token=${generatedToken}&token=${generatedToken}&view=2`,
        { redirect: "manual" },
      );
      expect(trade.status).toBe(303);
      expect(trade.headers.get("location")).toBe("/chats?tab=1&view=2");
      expect(trade.headers.get("location")).not.toContain(generatedToken);
      const setCookie = trade.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      expect(setCookie).not.toContain(generatedToken);
      const expectedCookieVal = createHash("sha256")
        .update(`yuki-cookie:${generatedToken}`)
        .digest("base64url");
      expect(expectedCookieVal.length).toBe(43);
      const cookiePair = setCookie.split(";")[0] ?? "";
      expect(cookiePair).toBe(`yuki_session=${expectedCookieVal}`);
      const withCookie = await fetch(`${host1.baseUrl}/`, {
        headers: { cookie: cookiePair },
      });
      expect(withCookie.status).toBe(200);
      expect(await withCookie.text()).toContain("protected-app");

      // Open redirect attempts via /\evil.com and //evil.com MUST be blocked or normalized safely.
      const backslashRedirect = await rawHttpRequest(
        host1.port,
        `GET ${String.raw`/\evil.com`}?token=${generatedToken} HTTP/1.1\r\nHost: 127.0.0.1:${String(host1.port)}\r\nConnection: close\r\n\r\n`,
      );
      expect(backslashRedirect.status).toBe(400);
      expect(backslashRedirect.headers).not.toContain("Location:");

      const doubleSlashRedirect = await rawHttpRequest(
        host1.port,
        `GET //evil.com?token=${generatedToken} HTTP/1.1\r\nHost: 127.0.0.1:${String(host1.port)}\r\nConnection: close\r\n\r\n`,
      );
      expect(doubleSlashRedirect.status).toBe(303);
      expect(doubleSlashRedirect.headers).toContain("Location: /evil.com\r\n");

      // Duplicate ?token=<valid>&token=<wrong> MUST fail closed 401.
      const mixedDupToken = await fetch(
        `${host1.baseUrl}/?token=${generatedToken}&token=wrong-token`,
        { redirect: "manual" },
      );
      expect(mixedDupToken.status).toBe(401);

      await host1.stop();

      // 3. Restart reusing existing --token-file reads the exact same token without regenerating.
      const host2 = await launchStandaloneBloodHost({
        dataDir: dataDirCreate,
        migrationsDir,
        tokenFile: createdTokenFile,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      handles.push(host2);
      expect(readFileSync(createdTokenFile, "utf8").trim()).toBe(
        generatedToken,
      );
      const host2Version = await fetch(`${host2.baseUrl}/version`, {
        headers: { authorization: `Bearer ${generatedToken}` },
      });
      expect(host2Version.status).toBe(200);
      await host2.stop();

      // 3b. Explicit --auth-token overrides --token-file without creating or mutating it.
      const untouchedTokenFile = join(root, "never-created-token");
      const overrideToken = "explicit-override-auth-token-987654321";
      const hostOverride = await launchStandaloneBloodHost({
        dataDir: join(root, "data-override"),
        migrationsDir,
        authToken: overrideToken,
        tokenFile: untouchedTokenFile,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      handles.push(hostOverride);
      expect(existsSync(untouchedTokenFile)).toBe(false);
      const overrideVersion = await fetch(`${hostOverride.baseUrl}/version`, {
        headers: { authorization: `Bearer ${overrideToken}` },
      });
      expect(overrideVersion.status).toBe(200);
      await hostOverride.stop();

      // 4. Fail closed on symlinked, directory, or too-short --token-file.
      const symlinkTok = join(root, "tok-link");
      symlinkSync(createdTokenFile, symlinkTok);
      await expect(
        launchStandaloneBloodHost({
          dataDir: join(root, "data-sym"),
          migrationsDir,
          tokenFile: symlinkTok,
          bloodServerBin,
          sqliteLib: resolveTestSqliteLib(),
          readyTimeoutMs: 5000,
        }),
      ).rejects.toThrow(/regular file/u);

      const dirTok = join(root, "tok-dir");
      mkdirSync(dirTok, { recursive: true });
      await expect(
        launchStandaloneBloodHost({
          dataDir: join(root, "data-dir-tok"),
          migrationsDir,
          tokenFile: dirTok,
          bloodServerBin,
          sqliteLib: resolveTestSqliteLib(),
          readyTimeoutMs: 5000,
        }),
      ).rejects.toThrow(/regular file/u);

      const shortTok = join(root, "tok-short");
      writeFileSync(shortTok, "too-short\n", { mode: 0o600 });
      await expect(
        launchStandaloneBloodHost({
          dataDir: join(root, "data-short-tok"),
          migrationsDir,
          tokenFile: shortTok,
          bloodServerBin,
          sqliteLib: resolveTestSqliteLib(),
          readyTimeoutMs: 5000,
        }),
      ).rejects.toThrow(/at least 16/u);

      // Group/world-readable existing --token-file (0644) MUST be rejected fail-closed!
      const looseTok = join(root, "tok-loose");
      writeFileSync(looseTok, `${generatedToken}\n`, { mode: 0o644 });
      chmodSync(looseTok, 0o644);
      await expect(
        launchStandaloneBloodHost({
          dataDir: join(root, "data-loose-tok"),
          migrationsDir,
          tokenFile: looseTok,
          bloodServerBin,
          sqliteLib: resolveTestSqliteLib(),
          readyTimeoutMs: 5000,
        }),
      ).rejects.toThrow(/mode 0600/u);

      // Unreadable token file fails closed when running as non-root.
      if (process.getuid !== undefined && process.getuid() !== 0) {
        const unreadableTok = join(root, "tok-unreadable");
        writeFileSync(unreadableTok, `${generatedToken}\n`, { mode: 0o000 });
        try {
          await expect(
            launchStandaloneBloodHost({
              dataDir: join(root, "data-unreadable-tok"),
              migrationsDir,
              tokenFile: unreadableTok,
              bloodServerBin,
              sqliteLib: resolveTestSqliteLib(),
              readyTimeoutMs: 5000,
            }),
          ).rejects.toThrow(/exited before becoming ready/u);
        } finally {
          chmodSync(unreadableTok, 0o600);
        }
      }
    });

    it("enforces exact same-origin loopback + repeatable --allow-origin, blocks cross-port loopback and header smuggling on HTTP + WS", async () => {
      const root = makeTempDir("yuki-n7-cors-");
      const token = "cors-origin-test-secret-token-0123456789";

      // 1. Unauthenticated loopback host MUST reject cross-port loopback origins (PM 192 / access.ts parity).
      const loopbackHost = await launchStandaloneBloodHost({
        dataDir: join(root, "data-lo"),
        migrationsDir,
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      handles.push(loopbackHost);

      const exactSameOrigin = `http://127.0.0.1:${String(loopbackHost.port)}`;
      const sameVer = await fetch(`${loopbackHost.baseUrl}/version`, {
        headers: { origin: exactSameOrigin },
      });
      expect(sameVer.status).toBe(200);
      expect(sameVer.headers.get("access-control-allow-origin")).toBe(
        exactSameOrigin,
      );
      const sameWs = await openWsHandshake(loopbackHost.wsUrl, {
        origin: exactSameOrigin,
      });
      expect(sameWs.status).toBe(101);

      for (const crossPortOrigin of [
        "http://127.0.0.1:3001",
        "http://localhost:5173",
        "http://[::1]:9999",
      ]) {
        const res = await fetch(`${loopbackHost.baseUrl}/version`, {
          headers: { origin: crossPortOrigin },
        });
        // M-016: plain HTTP routes allow foreign origins without CORS headers; WS upgrades reject 403.
        expect(res.status, `GET /version ${crossPortOrigin}`).toBe(200);
        expect(
          res.headers.get("access-control-allow-origin"),
          crossPortOrigin,
        ).toBeNull();
        expect(
          await openWsHandshake(loopbackHost.wsUrl, {
            origin: crossPortOrigin,
          }),
          `WS /ws ${crossPortOrigin}`,
        ).toEqual({ status: 403 });
        expect(
          await openWsHandshake(loopbackHost.wireUrl, {
            origin: crossPortOrigin,
          }),
          `WS /wire ${crossPortOrigin}`,
        ).toEqual({ status: 403 });
      }
      await loopbackHost.stop();

      // 2. Gated host with explicit repeatable --allow-origin (including an allowed loopback dev port).
      const host = await launchStandaloneBloodHost({
        dataDir: join(root, "data"),
        migrationsDir,
        authToken: token,
        allowOrigins: [
          "http://127.0.0.1:3000",
          "https://client-a.example",
          "https://client-b.example:8443",
        ],
        bloodServerBin,
        sqliteLib: resolveTestSqliteLib(),
      });
      handles.push(host);

      const authHeaders = (origin: string): Record<string, string> => ({
        authorization: `Bearer ${token}`,
        origin,
      });

      // Allowed origins: exact listener same-origin + exact repeatable --allow-origin entries.
      for (const okOrigin of [
        `http://127.0.0.1:${String(host.port)}`,
        "http://127.0.0.1:3000",
        "https://client-a.example",
        "https://client-b.example:8443",
      ]) {
        const res = await fetch(`${host.baseUrl}/version`, {
          headers: authHeaders(okOrigin),
        });
        expect(res.status, okOrigin).toBe(200);
        expect(res.headers.get("access-control-allow-origin"), okOrigin).toBe(
          okOrigin,
        );
        expect(res.headers.get("vary"), okOrigin).toContain("Origin");

        const preflight = await fetch(`${host.baseUrl}/api/v1/ops`, {
          method: "OPTIONS",
          headers: { origin: okOrigin },
        });
        expect(preflight.status, `OPTIONS ${okOrigin}`).toBe(204);
        expect(
          preflight.headers.get("access-control-allow-origin"),
          `OPTIONS ${okOrigin}`,
        ).toBe(okOrigin);

        const wsRes = await openWsHandshake(host.wsUrl, authHeaders(okOrigin));
        expect(wsRes.status, `WS ${okOrigin}`).toBe(101);
      }

      // Foreign AND unlisted cross-port loopback origins MUST be rejected with 403 on BOTH WebSocket upgrade
      // AND sensitive HTTP routes, even when carrying a valid Bearer token!
      for (const badOrigin of [
        "http://127.0.0.1:3001",
        "http://localhost:5173",
        "http://[::1]:5173",
        "https://evil.example",
        "https://client-a.example:8443",
        "https://client-b.example",
        "http://127.0.0.1.evil.example:3000",
        "http://localhost.evil.example:5173",
        "null",
      ]) {
        const wsRes = await openWsHandshake(host.wsUrl, authHeaders(badOrigin));
        expect(wsRes, `WS ${badOrigin}`).toEqual({ status: 403 });

        const verRes = await fetch(`${host.baseUrl}/version`, {
          headers: authHeaders(badOrigin),
        });
        // M-016: plain HTTP routes allow foreign origins without CORS headers; WS upgrades reject 403.
        expect(verRes.status, `GET /version ${badOrigin}`).toBe(200);
        expect(
          verRes.headers.get("access-control-allow-origin"),
          badOrigin,
        ).toBeNull();

        const apiRes = await fetch(`${host.baseUrl}/api/v1/ops`, {
          headers: authHeaders(badOrigin),
        });
        expect(apiRes.status, `GET /api/v1/ops ${badOrigin}`).toBe(200);
        expect(
          apiRes.headers.get("access-control-allow-origin"),
          badOrigin,
        ).toBeNull();

        const preflight = await fetch(`${host.baseUrl}/api/v1/ops`, {
          method: "OPTIONS",
          headers: { origin: badOrigin },
        });
        expect(preflight.status, `OPTIONS ${badOrigin}`).toBe(405);
        expect(
          preflight.headers.get("access-control-allow-origin"),
          badOrigin,
        ).toBeNull();
      }

      // Duplicate Origin header smuggling MUST be rejected fail-closed with 403.
      const smuggledOrigin = await rawHttpRequest(
        host.port,
        `GET /version HTTP/1.1\r\nHost: 127.0.0.1:${String(host.port)}\r\nAuthorization: Bearer ${token}\r\nOrigin: http://127.0.0.1:3000\r\nOrigin: https://evil.example\r\nConnection: close\r\n\r\n`,
      );
      expect(smuggledOrigin.status).toBe(403);

      // Duplicate Host header smuggling MUST be rejected with 400 (never reflecting evil Origin).
      const dupHost = await rawHttpRequest(
        host.port,
        `GET /version HTTP/1.1\r\nHost: evil.example\r\nHost: 127.0.0.1:${String(host.port)}\r\nAuthorization: Bearer ${token}\r\nOrigin: https://evil.example\r\nConnection: close\r\n\r\n`,
      );
      expect(dupHost.status).toBe(400);
      expect(dupHost.headers).not.toContain("Access-Control-Allow-Origin");

      // Duplicate Authorization header on WebSocket upgrade MUST be rejected with 400 (not 101).
      const dupAuthWs = await rawHttpRequest(
        host.port,
        `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${String(host.port)}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer ${token}\r\nAuthorization: Bearer wrong\r\n\r\n`,
      );
      expect(dupAuthWs.status).toBe(400);

      // Duplicate X-Yuki-Token header MUST be rejected with 400.
      const dupYukiTok = await rawHttpRequest(
        host.port,
        `GET /version HTTP/1.1\r\nHost: 127.0.0.1:${String(host.port)}\r\nX-Yuki-Token: ${token}\r\nX-Yuki-Token: wrong\r\nConnection: close\r\n\r\n`,
      );
      expect(dupYukiTok.status).toBe(400);
    });
  },
);
