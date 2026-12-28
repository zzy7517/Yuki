import {
  BrowserEngine,
  CdpConnection,
  CdpSession,
  discoverChromeExecutable,
} from "@yuki/browser-engine";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {
  request,
  type IncomingHttpHeaders,
  type RequestListener,
  type ServerOptions,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Artifacts } from "../src/artifacts";
import { ArtifactSharing, privateIPv4 } from "../src/artifacts/lan";
import { applyMigrations, loadMigrations, openDatabase } from "../src/db";
import { Store, sqlNumber } from "@yuki/host-core/store";

// Simulate the NIC and transport only. No test binds or connects beyond loopback.
const nic = vi.hoisted(() => ({
  address: "192.168.7.5",
  peer: "192.168.7.20",
  binds: new Array<string>(),
}));
vi.mock("node:os", async (original) => ({
  ...(await original<typeof import("node:os")>()),
  networkInterfaces: () => ({
    docker0: [{ address: "172.17.0.1", internal: false }],
    en0: [{ address: nic.address, internal: false }],
  }),
}));
vi.mock("node:http", async (original) => {
  const http = await original<typeof import("node:http")>();
  return {
    ...http,
    createServer: (options: ServerOptions, listener: RequestListener) => {
      const server = http.createServer(options, listener);
      const listen = server.listen.bind(server);
      Object.defineProperty(server, "listen", {
        value: (port: number, host: string) => {
          nic.binds.push(host);
          if (host !== "127.0.0.1") {
            server.prependListener("connection", (socket) => {
              Object.defineProperty(socket, "remoteAddress", {
                get: () => nic.peer,
              });
            });
          }
          return listen(port, "127.0.0.1");
        },
      });
      return server;
    },
  };
});

const input = {
  title: "</title><script>injected()</script>",
  kind: "html",
  filename: "index.html",
  actor: { kind: "user", agentId: null },
  bytes: Buffer.from(
    '<h1>Version one</h1><script src="/artifacts/_libs/react.js"></script><script src="inside.js"></script>',
  ),
  files: [
    {
      path: "inside.js",
      content:
        'addEventListener("message", () => parent.postMessage([window.origin, document.referrer,typeof React, typeof window.yuki], "*"));',
    },
  ],
} as const;
let root: string;
let store: Store;
let art: Artifacts;
let share: ArtifactSharing;
let id: string;
beforeEach(async () => {
  nic.address = "192.168.7.5";
  nic.peer = "192.168.7.20";
  nic.binds.length = 0;
  root = mkdtempSync(join(tmpdir(), "yuki-artifact-sharing-"));
  const db = openDatabase(join(root, "host.db"));
  applyMigrations(
    db,
    loadMigrations(join(import.meta.dirname, "../src/migrations/")),
  );
  store = new Store(db);
  art = new Artifacts(store, { dir: join(root, "artifacts") });
  id = (await art.write({ ...input, files: [...input.files] })).artifact.id;
  share = new ArtifactSharing(art);
});
afterEach(async () => {
  await share.close();
  store.db.close();
  rmSync(root, { recursive: true, force: true });
});

async function get(
  address: string,
  headers: Record<string, string> = {},
  body?: string,
) {
  const target = new URL(address);
  return new Promise<{
    status: number;
    headers: IncomingHttpHeaders;
    text: string;
    bytes: Buffer;
  }>((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: target.port,
        path: target.pathname + target.search,
        agent: false,
        method: body === undefined ? "GET" : "POST",
        headers: { host: target.host, ...headers },
      },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          parts.push(chunk);
        });
        res.on("end", () => {
          const bytes = Buffer.concat(parts);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bytes,
            text: bytes.toString(),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}
function pageUrl(html: string): string {
  const url = /<iframe [^>]*src="([^"]+)"/u.exec(html)?.[1];
  if (url === undefined || url === "") {
    throw new Error("No iframe");
  }
  return url;
}
function key(address: string) {
  return new URL(address).pathname.split("/")[2] ?? "";
}
async function start(artifact = id) {
  const { url } = await share.lan(artifact, "start");
  if (url === null || url === "") {
    throw new Error("Share did not start");
  }
  return url;
}

it("binds only a real private IPv4 interface and never opens a port for status", async () => {
  for (const ip of [
    "::1",
    "127.0.0.1",
    "0.0.0.0",
    "169.254.1.2",
    "172.32.1.2",
    "172.15.1.1",
    "100.65.1.2",
    "192.168.888.1",
    "8.8.8.8",
  ]) {
    expect(privateIPv4(ip)).toBe(false);
  }
  for (const ip of [
    "10.0.0.1",
    "192.168.1.1",
    "172.16.0.2",
    "172.31.255.254",
  ]) {
    expect(privateIPv4(ip)).toBe(true);
  }
  expect(await share.lan(id, "status")).toEqual({ url: null });
  nic.address = "203.0.113.1";
  await expect(start()).rejects.toThrow("No private IPv4");
  expect(nic.binds).toEqual([]);
});

it("separates shell and page credentials, serves local libraries and blocks other origins and proxies", async () => {
  const { url } = await share.open(id);
  expect(nic.binds).toEqual(["127.0.0.1"]);
  const shell = await get(url);
  expect(shell.status).toBe(200);
  expect(shell.text).toContain('sandbox="allow-scripts allow-forms"');
  expect(shell.text).not.toContain("allow-same-origin");
  expect(shell.text).not.toContain("<script>injected()");
  expect(shell.headers["content-security-policy"]).toContain(
    "script-src 'nonce-",
  );
  expect(shell.headers["access-control-allow-origin"]).toBeUndefined();
  const page = pageUrl(shell.text);
  const entry = await get(page);
  expect(entry.text).toContain("Version one");
  expect(entry.text).toContain(`${page}_libs/react.js`);
  expect(entry.headers["content-security-policy"]).toContain(
    "sandbox allow-scripts allow-forms",
  );
  expect(entry.headers["referrer-policy"]).toBe("no-referrer");
  expect(entry.text).not.toContain(key(url));
  expect(entry.text).not.toMatch(/yuki_session|access-token|ShellToken/u);
  const library = await get(`${page}_libs/react.js`, { origin: "null" });
  expect(library.status).toBe(200);
  const insideScript = await get(`${page}inside.js`);
  expect(insideScript.text).toContain("document.referrer");
  const parentState = await get(`${page}../state.json`);
  expect(parentState.status).toBe(404);
  expect((await get(page.replace(key(page), key(url)))).status).toBe(404);
  expect((await get(url.replace(key(url), key(page)))).status).toBe(404);
  const manifest = await get(page.replace(/1\/$/u, "app.webmanifest?v=1"));
  expect(manifest.status).toBe(404);
  for (const headers of [
    { host: "rebound.test" },
    { origin: "null" },
    { origin: "https://other.test" },
    { "x-forwarded-for": "127.0.0.1" },
    { via: "proxy" },
  ]) {
    expect((await get(url, headers)).status).toBe(404);
  }
  const comments = await get(`${url}comments`);
  expect(comments.status).toBe(404);
  expect((await get(url, {}, "{}")).status).toBe(404);
});

it("keeps PWA scope and install address across restart without restoring network shares", async () => {
  const [{ url }, other] = await Promise.all([
    share.open(id),
    share.open(id, 1),
  ]);
  expect(other.url).toBe(`${url}?v=1`);
  const home = new URL(url).pathname;
  const manifest = await get(`${url}app.webmanifest`);
  expect(JSON.parse(manifest.text)).toMatchObject({
    scope: home,
    start_url: home,
    id: home,
    display: "standalone",
  });
  const worker = await get(`${url}app-sw.js`);
  expect(worker.headers["service-worker-allowed"]).toBe(home);
  expect(worker.text).not.toContain("caches.");
  for (const size of [192, 512]) {
    const icon = await get(`${url}icon-${size}.png`);
    expect(icon.headers["content-type"]).toBe("image/png");
    expect(icon.bytes.readUInt32BE(16)).toBe(size);
    expect(icon.bytes.readUInt32BE(20)).toBe(size);
  }
  const lan = await start();
  const lanManifest = await get(`${lan}app.webmanifest`);
  expect(lanManifest.status).toBe(404);
  expect(
    readFileSync(join(art.directory, ".browser.json"), "utf8"),
  ).not.toContain(key(lan));
  await share.close();
  share = new ArtifactSharing(art);
  expect(await share.lan(id, "status")).toEqual({ url: null });
  expect((await get(url)).status).toBe(200);
  expect((await share.open(id)).url).toBe(url);
  await art.write({
    artifactId: id,
    actor: input.actor,
    bytes: Buffer.from("new version"),
  });
  expect((await get(pageUrl((await get(url)).text))).text).toContain(
    "new version",
  );
  expect((await get(pageUrl((await get(other.url)).text))).text).toContain(
    "Version one",
  );
});

it("allows same-origin LAN comments only, isolated by invitation and version, never as a package file", async () => {
  const url = await start();
  expect(nic.binds).toEqual([nic.address]);
  expect(url).not.toContain(id);
  expect(await start()).toBe(url);
  const page = pageUrl((await get(url)).text);
  const endpoint = `${url}comments`;
  const headers = {
    origin: new URL(url).origin,
    "content-type": "application/json",
  };
  const prompt = "<script>doNotRun()</script>";
  const message = JSON.stringify({ version: 1, body: prompt });
  for (const changes of [
    { origin: "null" },
    { origin: "https://other.test" },
    { "sec-fetch-site": "cross-site" },
    { "content-type": "text/plain" },
    { "x-real-ip": "10.0.0.1" },
  ]) {
    expect(
      (await get(endpoint, { ...headers, ...changes }, message)).status,
    ).toBe(404);
  }
  nic.peer = "203.0.113.2";
  expect((await get(url)).status).toBe(404);
  nic.peer = "10.1.1.1";
  const sentComment = await get(`${page}comments`, headers, message);
  expect(sentComment.status).toBe(404);
  expect(
    (
      await get(
        endpoint,
        headers,
        JSON.stringify({ version: 1, body: "x".repeat(2001) }),
      )
    ).status,
  ).toBe(404);
  const disk = join(art.artifactDir(id), "visitors.json");
  expect(existsSync(disk)).toBe(false);
  const writes = await Promise.all([
    get(endpoint, headers, message),
    get(endpoint, headers, message),
  ]);
  expect(writes.map((r) => r.status)).toEqual([200, 200]);
  expect(JSON.parse((await get(endpoint)).text)).toEqual([
    { body: prompt },
    { body: prompt },
  ]);
  expect(readFileSync(disk, "utf8")).toContain(prompt);
  expect(
    store.readValue(sqlNumber, "SELECT count(*) FROM artifact_comment"),
  ).toBe(0);
  const visitors = await get(`${page}visitors.json`);
  expect(visitors.status).toBe(404);
  await expect(art.readSource(id, 1, "visitors.json")).rejects.toThrow();
  await art.write({
    artifactId: id,
    actor: input.actor,
    bytes: Buffer.from("two"),
  });
  expect((await get(page)).status).toBe(404);
  expect((await get(endpoint, headers, message)).status).toBe(404);
  expect((await get(endpoint)).text).toBe("[]");
  await share.lan(id, "stop");
  await expect(get(url)).rejects.toThrow();
  const next = await start();
  expect(key(next)).not.toBe(key(url));
  const nextComments = await get(`${next}comments`);
  expect(nextComments.text).toBe("[]");
  writeFileSync(disk, "broken");
  expect(
    (
      await get(
        `${next}comments`,
        headers,
        JSON.stringify({ version: 2, body: "late" }),
      )
    ).status,
  ).toBe(404);
  expect(readFileSync(disk, "utf8")).toBe("broken");
});

it("closes the last share on deletion, invalidates stale keys and serializes starts/stops", async () => {
  const other = (await art.write({ ...input, files: [] })).artifact.id;
  const [one, two] = await Promise.all([start(), start(other)]);
  expect(nic.binds).toHaveLength(1);
  expect(key(one)).not.toBe(key(two));
  art.softDelete(id);
  art.restore(id);
  expect((await get(one)).status).toBe(404);
  expect((await get(two)).status).toBe(200);
  await Promise.all([start(other), share.lan(other, "stop")]);
  await expect(get(two)).rejects.toThrow();
  const local = await share.open(id);
  art.softDelete(id);
  await share.lan(id, "status");
  await expect(get(local.url)).rejects.toThrow();
  art.restore(id);
  expect(key((await share.open(id)).url)).not.toBe(key(local.url));
});

it("does not overwrite damaged PWA state or create a listener on failed recovery", async () => {
  await share.close();
  const file = join(art.directory, ".browser.json");
  writeFileSync(file, "{");
  share = new ArtifactSharing(art);
  await expect(share.open(id)).rejects.toThrow();
  expect(readFileSync(file, "utf8")).toBe("{");
  expect(nic.binds).toEqual([]);
});

const chrome = discoverChromeExecutable({
  dataDir: join(tmpdir(), "unused-browser-probe"),
});
it.skipIf(chrome.executablePath === null || chrome.executablePath === "")(
  "loads the opaque frame and registers a scoped PWA worker in offline Chromium",
  { timeout: 60_000 },
  async () => {
    const { url } = await share.open(id);
    let socket = "";
    const engine = new BrowserEngine({
      onEvent: (event) => {
        if (event.type === "browserStarted") {
          socket = event.wsUrl;
        }
      },
      managed: {
        headless: true,
        noSandbox: true,
        launchTimeoutMs: 30_000,
        dataDir: join(root, "browser"),
        extraArgs: [
          "--disable-background-networking",
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
          "--no-proxy-server",
        ],
      },
    });
    try {
      const { tabId, targetId } = await engine.openTab({ url });
      const tab = engine.getTab(tabId);
      // Sandboxed frames may run in their own process. Their console is not
      // necessarily part of the shell CDP session. This fixture-only handshake
      // tests the actual frame origin and loaded library in either topology.
      const probe = await tab.evaluate(`new Promise(resolve => {
        const child = document.querySelector("iframe").contentWindow;
        addEventListener("message", event => {
          if (event.source === child) resolve([event.origin, ...event.data]);
        });
        child.postMessage("probe", "*");
      })`);
      expect(probe.value).toEqual(["null", "null", "", "object", "undefined"]);
      expect(
        (
          await tab.evaluate(
            "document.querySelector('iframe').contentDocument===null",
          )
        ).value,
      ).toBe(true);
      expect(
        (await tab.evaluate("navigator.serviceWorker.ready.then(r=>r.scope)"))
          .value,
      ).toBe(url);
      const cdp = await CdpConnection.connect(socket);
      try {
        const { sessionId } = await cdp.send("Target.attachToTarget", {
          targetId,
          flatten: true,
        });
        if (typeof sessionId !== "string") {
          throw new TypeError("Missing session");
        }
        const session = new CdpSession(cdp, sessionId);
        try {
          const metadata = await session.send("Page.getAppManifest");
          expect(metadata.url).toBe(`${url}app.webmanifest`);
          expect(metadata.errors).toEqual([]);
          const install = await session.send("Page.getInstallabilityErrors");
          expect(install.installabilityErrors).toEqual([]);
        } finally {
          session.dispose();
        }
      } finally {
        cdp.close();
      }
      expect(tab.console({ level: "error" })).toEqual([]);
    } finally {
      await engine.close();
    }
  },
);
