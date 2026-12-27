import { expectPresent } from "../../../test/expect-present";
import { clientHello } from "@yuki/client-wire-proto";
/*
 * Who may reach the host: the origin check and the token gate (`access.ts`), read as rules with
 * no port, and then over the port a client really opens.
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { describe, expect, it } from "vitest";
import { createAccess, isLoopback } from "../src/access";
import { startHost } from "../src/host";

/** A directory that exists only for the test that made it. */
function scratch<T>(run: (dataDir: string) => T): T {
  const dataDir = mkdtempSync(join(tmpdir(), "yuki-access-"));
  try {
    return run(dataDir);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

/** What the rules say to one request: `undefined` lets it in. */
function ask(
  access: ReturnType<typeof createAccess>,
  path: string,
  headers: Record<string, string> = {},
  host = "127.0.0.1:8788",
): Response | undefined {
  return access.authorize(asked(path, headers, host));
}

/** The request a client would make for `path`, as the rules read one. */
function asked(
  path: string,
  headers: Record<string, string> = {},
  host = "127.0.0.1:8788",
): Request {
  return new Request(`http://${host}${path}`, { headers });
}

/** The cookie a response sets, as a browser would send it back. */
const cookieOf = (response: Response): string =>
  (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

const TOKEN = "a-token-long-enough-to-keep";

describe("the origin check", () => {
  it("lets this machine's own pages in, and a client that is not a browser", () => {
    scratch((dataDir) => {
      const access = createAccess({ hostname: "127.0.0.1", dataDir });
      // No gate on loopback.
      expect(access.token).toBeUndefined();
      // Not a browser: a script, a native app on a phone.
      expect(ask(access, "/ws")).toBeUndefined();
      // The page the host itself serves.
      expect(
        ask(access, "/ws", { origin: "http://127.0.0.1:8788" }),
      ).toBeUndefined();
      expect(
        ask(
          access,
          "/ws",
          { origin: "http://localhost:8788" },
          "localhost:8788",
        ),
      ).toBeUndefined();
      // Another site's page, trying to drive the host through the user's browser.
      expect(
        ask(access, "/ws", { origin: "https://evil.example" })?.status,
      ).toBe(403);
      // Only the socket is checked: a page may be read from anywhere that passes the gate.
      expect(
        ask(access, "/version", { origin: "https://evil.example" }),
      ).toBeUndefined();
    });
  });

  it("is told which other origin is ours: the dev page's", () => {
    scratch((dataDir) => {
      const access = createAccess({
        hostname: "127.0.0.1",
        dataDir,
        allowOrigins: ["http://127.0.0.1:3000"],
      });
      expect(
        ask(access, "/ws", { origin: "http://127.0.0.1:3000" }),
      ).toBeUndefined();
      // The same site on another port is another origin.
      expect(
        ask(access, "/ws", { origin: "http://127.0.0.1:3001" })?.status,
      ).toBe(403);
      // A page that may open the socket may read what the port answers: so a client served by
      // its dev server sees `/up` as the host's own page does. Another site's page may not.
      expect(
        access.allowedOrigin(asked("/up", { origin: "http://127.0.0.1:3000" })),
      ).toBe("http://127.0.0.1:3000");
      expect(
        access.allowedOrigin(asked("/up", { origin: "http://127.0.0.1:3001" })),
      ).toBeUndefined();
      expect(
        access.allowedOrigin(asked("/up", { origin: "https://evil.example" })),
      ).toBeUndefined();
      // Not a browser page (a script, a native app): there is no origin to answer.
      expect(access.allowedOrigin(asked("/up"))).toBeUndefined();
    });
  });

  it("knows which addresses are this machine's own", () => {
    for (const name of [
      "127.0.0.1",
      "127.8.8.8",
      "localhost",
      "LOCALHOST",
      "[::1]",
      "::1",
    ]) {
      expect(isLoopback(name), name).toBe(true);
    }
    for (const name of ["0.0.0.0", "192.168.1.8", "example.com", "::"]) {
      expect(isLoopback(name), name).toBe(false);
    }
  });
});

describe("the token gate", () => {
  it("is on when the host listens beyond loopback, with a token file of its own", () => {
    scratch((dataDir) => {
      const access = createAccess({ hostname: "0.0.0.0", dataDir });
      expect(access.tokenFile).toBe(join(dataDir, "access-token"));
      expect(access.token).toEqual(expect.any(String));
      expect(statSync(expectPresent(access.tokenFile)).mode & 0o777).toBe(
        0o600,
      );
      expect(ask(access, "/version")?.status).toBe(401);
    });
  });

  it("asks everything but `/up` for the token, in any of its three forms", () => {
    scratch((dataDir) => {
      const access = createAccess({
        hostname: "127.0.0.1",
        dataDir,
        tokenFile: join(dataDir, "token"),
      });
      const token = expectPresent(access.token);
      // Always answered, token or not: a process manager asks this.
      expect(ask(access, "/up")).toBeUndefined();
      // A browser reads this without the session cookie.
      expect(ask(access, "/manifest.webmanifest")).toBeUndefined();
      expect(ask(access, "/version")?.status).toBe(401);
      expect(ask(access, "/ws")?.status).toBe(401);
      // A script.
      expect(
        ask(access, "/ws", { authorization: `Bearer ${token}` }),
      ).toBeUndefined();
      expect(
        ask(access, "/ws", { authorization: `Bearer ${token}x` })?.status,
      ).toBe(401);
      // A browser is let in by opening the token link once: the token is traded for a cookie
      // that holds a hash of it, never the token, and the address is left without it.
      const page = expectPresent(ask(access, `/some/path?x=1&token=${token}`));
      expect(page.status).toBe(303);
      expect(page.headers.get("location")).toBe("/some/path?x=1");
      const set = page.headers.get("set-cookie") ?? "";
      const cookie = cookieOf(page);
      expect(cookie).toMatch(/^yuki_session=/u);
      expect(cookie).not.toContain(token);
      expect(set).toContain("HttpOnly");
      expect(set).toContain("SameSite=Strict");
      expect(ask(access, "/version", { cookie })).toBeUndefined();
      // The cookie does not open the socket to another site's page.
      expect(
        ask(access, "/ws", { cookie, origin: "https://evil.example" })?.status,
      ).toBe(403);
      // A wrong token trades nothing, and a socket cannot follow the trade.
      expect(ask(access, "/?token=wrong")?.status).toBe(401);
      expect(ask(access, `/ws?token=${token}`)?.status).toBe(401);
    });
  });

  it("reads the token it was given, and refuses one too short to be a secret", () => {
    scratch((dataDir) => {
      const tokenFile = join(dataDir, "token");
      writeFileSync(tokenFile, `${TOKEN}\n`);
      expect(
        createAccess({ hostname: "127.0.0.1", dataDir, tokenFile }).token,
      ).toBe(TOKEN);
      writeFileSync(tokenFile, "short\n");
      expect(() =>
        createAccess({ hostname: "127.0.0.1", dataDir, tokenFile }),
      ).toThrow(/shorter/u);
    });
  });
});

/** Open a socket as a client would, and say how it went: the first frame, or the refusal. */
function open(
  url: string,
  headers: Record<string, string> = {},
): Promise<{ frame: { type: string } } | { status: number }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, { headers, handshakeTimeout: 4000 });
    socket.once("open", () => {
      socket.send(clientHello());
    });
    socket.once("message", (data) => {
      const frame = JSON.parse(String(data)) as { type: string };
      socket.close();
      resolve({ frame });
    });
    socket.on("unexpected-response", (_request, response) => {
      socket.terminate();
      resolve({ status: response.statusCode ?? 0 });
    });
    socket.on("error", reject);
  });
}

const noRuntimes = { get: () => undefined, list: () => [] };

describe("the host's port, as a stranger and as someone let in", () => {
  it("is open only with the token, and tells a process manager it is up", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "yuki-port-"));
    const host = await startHost({
      dataDir,
      port: 0,
      tokenFile: join(dataDir, "access-token"),
      allowOrigins: ["http://127.0.0.1:3000"],
      runtimes: noRuntimes,
    });
    try {
      const { url } = host;
      const ws = `${url.replace("http://", "ws://")}/ws`;
      const token = expectPresent(host.token);
      expect(token).toEqual(expect.any(String));

      // Always answered, token or not.
      const up = await fetch(`${url}/up`);
      expect(up.status).toBe(200);
      expect(await up.text()).toBe("ok\n");
      expect(up.headers.get("access-control-allow-origin")).toBeNull();
      // The dev page's own request may read the answer; another site's page may read none of them.
      const from = (origin: string) =>
        fetch(`${url}/version`, { headers: { origin } });
      const dev = await from("http://127.0.0.1:3000");
      expect(dev.headers.get("access-control-allow-origin")).toBe(
        "http://127.0.0.1:3000",
      );
      expect(dev.headers.get("vary")).toBe("origin");
      const other = await from("https://evil.example");
      expect(other.headers.get("access-control-allow-origin")).toBeNull();
      expect((await fetch(`${url}/version`)).status).toBe(401);
      const version = await fetch(`${url}/version`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const info: unknown = await version.json();
      const versionText: unknown = expect.any(String);
      const checkoutCommit: unknown = expect.stringMatching(/^[0-9a-f]{40}$/u);
      expect(info).toEqual({
        name: "yuki",
        version: versionText,
        commit: checkoutCommit,
      });

      // A socket with no token is refused before it is opened.
      expect(await open(ws)).toEqual({ status: 401 });
      expect(
        await open(ws, { authorization: `Bearer ${token}` }),
      ).toMatchObject({ frame: { type: "hello" } });

      // Another site's page is refused by its origin, token or not; the dev page's is let in.
      expect(
        await open(ws, {
          origin: "https://evil.example",
          authorization: `Bearer ${token}`,
        }),
      ).toEqual({
        status: 403,
      });
      expect(
        await open(ws, {
          origin: "http://127.0.0.1:3000",
          authorization: `Bearer ${token}`,
        }),
      ).toMatchObject({ frame: { type: "hello" } });

      // A browser is let in by the token link once.
      const trade = await fetch(`${url}/?token=${token}`, {
        redirect: "manual",
      });
      expect(trade.status).toBe(303);
      const cookie = cookieOf(trade);
      expect(
        (
          await fetch(`${url}/version`, {
            headers: { cookie },
            redirect: "manual",
          })
        ).status,
      ).toBe(200);
      expect(
        (await fetch(`${url}/?token=wrong`, { redirect: "manual" })).status,
      ).toBe(401);

      // With no web client built, anything else is not found.
      expect(
        (
          await fetch(`${url}/`, {
            headers: { authorization: `Bearer ${token}` },
          })
        ).status,
      ).toBe(404);
    } finally {
      await host.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
