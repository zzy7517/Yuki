/** Two independent, capability-addressed listeners. Neither is mounted on the Yuki origin. */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open, rename, rm, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { dirname, join } from "node:path";
import { Refusal } from "@yuki/host-core/wire";
import type { Artifacts } from "./index";
import { artifactResource, artifactVersion, readOnlyPage } from "./preview";
import { appIcon, manifest, worker } from "./pwa";
import { viewerShell } from "./shell";

const LIMIT = 256;
const GUEST_BYTES = 2 * 1024 * 1024;
const LOOPBACK = "127.0.0.1";
const token = (): string => randomBytes(24).toString("hex");

export function privateIPv4(ip: string): boolean {
  return (
    isIPv4(ip) && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/u.test(ip)
  );
}

function lanHost(): string {
  const bridge =
    /^(?:docker|veth|virbr|vmnet|vboxnet|vEthernet|VirtualBox|VMware|podman|cni|flannel|lxcbr|lxdbr|incusbr|br-[0-9a-f]{12}|bridge\d{3})/iu;
  for (const [name, addresses] of Object.entries(networkInterfaces())) {
    if (bridge.test(name)) {
      continue;
    }
    const entry = addresses?.find((a) => !a.internal && privateIPv4(a.address));
    if (entry) {
      return entry.address;
    }
  }
  throw new Refusal(
    "lan_unavailable",
    "No private IPv4 interface is available",
  );
}

const proxyHeader =
  /^(?:forwarded$|x-forwarded|x-original-|x-real-ip$|via$|cf-|cdn-loop$|true-client-ip$|fly-client-ip$|tailscale-|x-proxy-|x-tunnel-)/iu;

function allowed(
  req: IncomingMessage,
  origin: string,
  lan: boolean,
  page: boolean,
): boolean {
  const host = req.headers.host;
  const peer = req.socket.remoteAddress ?? "";
  if (
    host === undefined ||
    host === "" ||
    `http://${host}` !== origin ||
    req.headersDistinct.host?.length !== 1 ||
    (req.headersDistinct.origin && req.headersDistinct.origin.length !== 1) ||
    (lan ? !privateIPv4(peer) : peer !== LOOPBACK) ||
    Object.keys(req.headers).some((name) => proxyHeader.test(name))
  ) {
    return false;
  }
  const from = req.headers.origin;
  if (req.method === "GET" || req.method === "HEAD") {
    return from === undefined || from === origin || (page && from === "null");
  }
  const site = req.headers["sec-fetch-site"];
  return (
    lan &&
    !page &&
    req.method === "POST" &&
    from === origin &&
    (site === undefined || site === "" || site === "same-origin") &&
    /^application\/json(?:;|$)/iu.test(req.headers["content-type"] ?? "")
  );
}

function valid(condition: unknown): asserts condition {
  const passed = Boolean(condition);
  if (!passed) {
    throw new Refusal("not_found", "Preview unavailable");
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Missing is empty. Malformed, unreadable, symlinked and oversized files must never be replaced.
async function readJSON(path: string, max: number): Promise<unknown> {
  try {
    valid((await lstat(dirname(path))).isDirectory());
    valid((await lstat(path)).isFile());
    const file = await open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const stat = await file.stat();
      valid(stat.isFile() && stat.size <= max);
      return JSON.parse(await file.readFile("utf8"));
    } finally {
      await file.close();
    }
  } catch (error) {
    if (object(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

async function writeJSON(
  path: string,
  value: unknown,
  max: number,
): Promise<void> {
  const text = JSON.stringify(value);
  valid(
    Buffer.byteLength(text) <= max &&
      (await lstat(dirname(path))).isDirectory(),
  );
  const part = `${path}.${token()}.tmp`;
  try {
    await writeFile(part, text, { flag: "wx", mode: 0o600 });
    await rename(part, path);
  } finally {
    await rm(part, { force: true });
  }
}

async function readComment(
  req: IncomingMessage,
  version: number,
): Promise<string> {
  const raw: Buffer[] = [];
  let size = 0;
  for await (const bytes of req) {
    size += bytes.length;
    valid(size <= 16_384);
    raw.push(bytes);
  }
  const input: unknown = JSON.parse(Buffer.concat(raw).toString("utf8"));
  valid(
    object(input) &&
      input.version === version &&
      typeof input.body === "string" &&
      input.body.trim() &&
      input.body.length <= 2000,
  );
  return input.body.trim();
}

function grant(id: string, shell = token()) {
  return {
    id,
    shell,
    session: token(),
    pages: new Map<number, string>(),
    writes: new Array<number>(),
  };
}
type Grant = ReturnType<typeof grant>;

async function comments(
  artifacts: Artifacts,
  share: Grant,
  version: number,
  body: string | undefined,
): Promise<string> {
  const path = join(artifacts.artifactDir(share.id), "visitors.json");
  const saved = await readJSON(path, GUEST_BYTES);
  const rows: unknown = saved === undefined ? [] : saved;
  valid(
    Array.isArray(rows) &&
      rows.every(
        (r) =>
          object(r) &&
          typeof r.session === "string" &&
          typeof r.body === "string" &&
          Number.isSafeInteger(r.version),
      ),
  );
  if (body !== undefined) {
    const now = Date.now();
    share.writes = share.writes.filter((t) => t > now - 60_000);
    valid(share.writes.length < 30 && rows.length < 1000);
    share.writes.push(now);
    rows.push({ session: share.session, version, body, createdAt: now });
    valid(artifacts.get(share.id)?.currentVersion === version);
    await writeJSON(path, rows, GUEST_BYTES);
  }
  // Never return another invitation's comments or any local annotation.
  return JSON.stringify(
    rows
      .filter((r) => r.session === share.session && r.version === version)
      .map((r) => ({ body: r.body }))
      .reverse(),
  );
}

function reject(res: ServerResponse): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(404, { Connection: "close" }).end();
}

function reply(
  res: ServerResponse,
  type: string,
  body: string | Buffer,
  policy = "default-src 'none'; sandbox",
): void {
  res.writeHead(200, {
    "Content-Type": type,
    "Content-Security-Policy": policy,
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

class Viewer {
  readonly grants = new Map<string, Grant>();
  readonly #server: Server;
  #busy = 0;
  port = 0;
  get origin(): string {
    return `http://${this.host}:${this.port}`;
  }

  constructor(
    readonly artifacts: Artifacts,
    readonly host: string,
    readonly serial: <T>(work: () => Promise<T>) => Promise<T>,
  ) {
    this.#server = createServer(
      { requestTimeout: 12_000, headersTimeout: 8000, maxHeaderSize: 16_384 },
      (req, res) => {
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Robots-Tag", "noindex");
        if (this.#busy >= 16) {
          reject(res);
          return;
        }
        void this.#serveLimited(req, res);
      },
    );
    this.#server.maxConnections = 64;
    this.#server.setTimeout(15_000);
  }

  async start(port = 0): Promise<void> {
    this.#server.listen(port, this.host);
    await once(this.#server, "listening");
    const address = this.#server.address();
    valid(address && typeof address !== "string");
    this.port = address.port;
    this.#server.unref();
  }

  async stop(): Promise<void> {
    this.grants.clear();
    if (!this.#server.listening) {
      return;
    }
    const done = once(this.#server, "close");
    this.#server.close();
    this.#server.closeAllConnections();
    await done;
  }

  async #serveLimited(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    this.#busy++;
    try {
      await this.#serve(req, res);
    } catch {
      reject(res);
    } finally {
      this.#busy--;
    }
  }

  async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const lan = this.host !== LOOPBACK;
    const raw = req.url ?? "";
    const isPage = raw.startsWith("/p/");
    valid(allowed(req, this.origin, lan, isPage));
    const route = /^\/(s|p)\/([a-f0-9]{48})\/([^?#]*)(?:\?([^#]*))?$/u.exec(
      raw,
    );
    valid(route && route[2]);
    const key = route[2];
    const rest = route[3] ?? "";
    const file = isPage ? /^(\d+)\/(.*)$/u.exec(rest) : null;
    valid(!isPage || file);
    const query = new URLSearchParams(route[4]);
    const asked = file
      ? Number(file[1])
      : !lan && query.has("v")
        ? Number(query.get("v"))
        : undefined;
    const share = Array.from(this.grants.values()).find((g) =>
      isPage
        ? asked !== undefined && g.pages.get(asked) === key
        : g.shell === key,
    );
    valid(share);
    const detail = this.artifacts.get(share.id);
    const version = asked ?? detail?.currentVersion;
    valid(
      detail &&
        version &&
        (!lan || version === detail.currentVersion) &&
        detail.versions.some((v) => v.version === version),
    );
    const active = (): boolean =>
      this.grants.get(share.id) === share &&
      (!lan || this.artifacts.get(share.id)?.currentVersion === version);
    if (file) {
      const path = decodeURIComponent(file[2] ?? "");
      if (path === "") {
        const entry = await this.artifacts.readText(share.id, version);
        valid(active());
        const page = readOnlyPage(
          entry.text,
          `${this.origin}/p/${key}/${version}/`,
        );
        reply(res, "text/html; charset=utf-8", page.html, page.policy);
      } else {
        const resource = await artifactResource(
          this.artifacts,
          share.id,
          version,
          path,
        );
        valid(active());
        res.setHeader("Access-Control-Allow-Origin", "*");
        reply(res, resource.contentType, resource.bytes);
      }
      return;
    }
    res.setHeader("X-Frame-Options", "DENY");
    if (lan && rest === "comments") {
      const body =
        req.method === "POST" ? await readComment(req, version) : undefined;
      const data = await this.serial(async () => {
        valid(active());
        return comments(this.artifacts, share, version, body);
      });
      valid(active());
      reply(res, "application/json; charset=utf-8", data);
      return;
    }
    valid(req.method !== "POST");
    const home = `/s/${share.shell}/`;
    if (rest === "") {
      if (lan) {
        for (const n of share.pages.keys())
          if (n !== version) share.pages.delete(n);
      }
      const page = share.pages.get(version) ?? token();
      share.pages.set(version, page);
      const zh = /^zh\b/iu.test(req.headers["accept-language"] ?? "");
      const shell = viewerShell(
        detail.title,
        version,
        `${this.origin}/p/${page}/${version}/`,
        lan,
        zh,
      );
      reply(res, "text/html; charset=utf-8", shell.html, shell.policy);
      return;
    }
    valid(!lan);
    if (rest === "app.webmanifest") {
      reply(res, "application/manifest+json", manifest(detail.title, home));
    } else if (rest === "app-sw.js") {
      res.setHeader("Service-Worker-Allowed", home);
      reply(
        res,
        "text/javascript; charset=utf-8",
        worker,
        "default-src 'none'; connect-src 'self'",
      );
    } else {
      const icon = appIcon(rest);
      valid(icon);
      reply(res, "image/png", icon);
    }
  }
}

/** A local PWA keeps its address after restart. LAN invitations are deliberately volatile. */
export class ArtifactSharing {
  readonly #path: string;
  readonly #off: () => void;
  #local: Viewer | undefined;
  #lan: Viewer | undefined;
  #tail = Promise.resolve();
  #closed = false;
  #failed = false;
  readonly #serial = <T>(work: () => Promise<T>): Promise<T> => {
    const running = this.#tail.then(work);
    this.#tail = running.then(
      () => {},
      () => {},
    );
    return running;
  };

  constructor(readonly artifacts: Artifacts) {
    this.#path = join(artifacts.directory, ".browser.json");
    this.#off = artifacts.onChange(({ artifactId, kind }) => {
      if (kind !== "deleted") {
        return;
      }
      const removed = this.#local?.grants.delete(artifactId);
      this.#lan?.grants.delete(artifactId);
      void this.#serial(async () => {
        try {
          // A pending bind can complete between deletion and this queue turn.
          this.#lan?.grants.delete(artifactId);
          if (
            this.#local?.grants.delete(artifactId) === true ||
            removed === true
          ) {
            await this.#save();
          }
        } finally {
          await this.#stopEmpty();
        }
      }).catch(() => {
        this.#failed = true;
      });
    });
    void this.#serial(async () => {
      try {
        await this.#resume();
      } catch {
        this.#failed = true;
        await this.#local?.stop();
        this.#local = undefined;
      }
    });
  }

  async #resume(): Promise<void> {
    const state = await readJSON(this.#path, 128 * 1024);
    if (state === undefined) {
      return;
    }
    valid(
      object(state) &&
        typeof state.port === "number" &&
        Number.isInteger(state.port) &&
        state.port >= 1024 &&
        state.port <= 65_535 &&
        Array.isArray(state.links) &&
        state.links.length <= LIMIT,
    );
    const viewer = new Viewer(this.artifacts, LOOPBACK, this.#serial);
    for (const link of state.links) {
      valid(
        object(link) &&
          typeof link.id === "string" &&
          typeof link.shell === "string" &&
          /^[a-f0-9]{48}$/u.test(link.shell),
      );
      if (this.artifacts.get(link.id)?.kind === "html") {
        viewer.grants.set(link.id, grant(link.id, link.shell));
      }
    }
    if (viewer.grants.size === 0 || this.#closed) {
      return;
    }
    this.#local = viewer;
    try {
      await viewer.start(state.port);
    } catch (error) {
      if (!object(error) || error.code !== "EADDRINUSE") {
        throw error;
      }
      // A different process could receive an old installed shortcut. Never reuse its keys.
      for (const link of viewer.grants.values()) {
        link.shell = token();
      }
      await viewer.start();
      await this.#save();
    }
  }

  async #save(): Promise<void> {
    if (!this.#local) {
      return;
    }
    const links = [...this.#local.grants.values()].map(({ id, shell }) => ({
      id,
      shell,
    }));
    await writeJSON(this.#path, { port: this.#local.port, links }, 128 * 1024);
  }

  async #stopEmpty(): Promise<void> {
    if (this.#lan && !this.#lan.grants.size) {
      await this.#lan.stop();
      this.#lan = undefined;
    }
    if (this.#local && !this.#local.grants.size) {
      await this.#local.stop();
      this.#local = undefined;
    }
  }

  open(artifactId: string, version?: number): Promise<{ url: string }> {
    return this.#serial(async () => {
      valid(!this.#closed && !this.#failed);
      const current = this.artifacts.get(artifactId)?.currentVersion;
      valid(current);
      artifactVersion(this.artifacts, artifactId, version ?? current);
      if (!this.#local) {
        const server = new Viewer(this.artifacts, LOOPBACK, this.#serial);
        await server.start();
        this.#local = server;
      }
      try {
        const server = this.#local;
        let link = server.grants.get(artifactId);
        if (!link) {
          valid(server.grants.size < LIMIT && this.artifacts.get(artifactId));
          link = grant(artifactId);
          server.grants.set(artifactId, link);
          try {
            await this.#save();
          } catch (error) {
            server.grants.delete(artifactId);
            throw error;
          }
        }
        valid(server.grants.has(artifactId));
        return {
          url: `${server.origin}/s/${link.shell}/${
            version === undefined ? "" : `?v=${version}`
          }`,
        };
      } finally {
        await this.#stopEmpty();
      }
    });
  }

  lan(
    artifactId: string,
    action: "status" | "start" | "stop",
  ): Promise<{ url: string | null }> {
    return this.#serial(async () => {
      valid(!this.#closed && ["status", "start", "stop"].includes(action));
      if (action === "stop") {
        this.#lan?.grants.delete(artifactId);
      }
      if (action === "start" && !this.#lan) {
        valid(this.artifacts.get(artifactId)?.kind === "html");
        const server = new Viewer(this.artifacts, lanHost(), this.#serial);
        await server.start();
        this.#lan = server;
      }
      try {
        const server = this.#lan;
        if (!server) {
          return { url: null };
        }
        let link = server.grants.get(artifactId);
        if (action === "start" && !link) {
          valid(
            server.grants.size < LIMIT &&
              this.artifacts.get(artifactId)?.kind === "html",
          );
          link = grant(artifactId);
          server.grants.set(artifactId, link);
        }
        return { url: link ? `${server.origin}/s/${link.shell}/` : null };
      } finally {
        await this.#stopEmpty();
      }
    });
  }

  close(): Promise<void> {
    this.#closed = true;
    this.#off();
    return this.#serial(async () => {
      await Promise.all([this.#local?.stop(), this.#lan?.stop()]);
    });
  }
}
