/*
 * Everything on the host's port that is not the socket: whether the host is up, what it is, and
 * the web client's files when a built client is given.
 *
 * The web client is a single page (`nsh package --target web`): its page is served at every path
 * of the app, and its files at the root. What the build writes is what is served: the engine is a
 * 10 MB WebAssembly file, so the compressed copy of each file (`.br`, `.gz`, beside it) is served
 * to a browser that takes one, and a file named by what it holds is kept for good once fetched.
 *
 * A file a message carries is the other thing on the port (`/attachments/<id>`, `attachments.ts`):
 * a picture as itself, so a page draws it; anything else as bytes to save, never as something a
 * browser would run in the host's own origin. The token gate is the pipe's, and it runs before
 * this: whoever may read the socket may read a file, a draft's as well as a message's — this host
 * has one reader, and the id is the whole of what is asked.
 */
import {
  type ArtifactKind,
  type ArtifactVersionView,
  type AttachmentView,
  type UpgradeStatusView,
  isPictureType,
} from "@yuki/client-contracts";

import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import type { Artifacts } from "./artifacts";
import { artifactLibrary } from "./artifacts/libs";
import { Refusal } from "@yuki/host-core/wire";

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".bin": "application/octet-stream",
  ".txt": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

/**
 * A file the build named by what it holds: a 10-character hash in its name, or in its
 * directory's. Such a file is never rewritten under the same name.
 */
const NAMED_BY_CONTENT = /(?:^|[./])[0-9a-f]{10}(?=[./]|$)/u;

/** The compressed copies the build writes beside each file, the smallest first. */
const COPIES: ReadonlyArray<readonly [encoding: string, suffix: string]> = [
  ["br", ".br"],
  ["gzip", ".gz"],
];

/** A file's bytes and when it was last written. */
interface Kept {
  bytes: Buffer;
  modified: number;
}

/** A file as it is on disk, or `undefined` when there is no such file. */
async function kept(path: string): Promise<Kept | undefined> {
  try {
    const [bytes, info] = await Promise.all([readFile(path), stat(path)]);
    return { bytes, modified: Math.floor(info.mtimeMs) };
  } catch {
    return undefined;
  }
}

/** A path under `root`, or `undefined`: a request never reaches outside the site's directory. */
function under(root: string, relative: string): string | undefined {
  const target = resolve(root, relative);
  return target === root || target.startsWith(root + sep) ? target : undefined;
}

/**
 * What `Accept-Encoding` says of one coding: its weight (0 is refused), or `undefined` when it is
 * not named (neither by itself nor by `*`). A request that says nothing of what it takes (`null`)
 * takes nothing compressed.
 */
function weight(said: string | null, coding: string): number | undefined {
  if (said === null) {
    return undefined;
  }
  let any: number | undefined;
  for (const part of said.split(",")) {
    const [name, ...parameters] = part
      .split(";")
      .map((piece) => piece.trim().toLowerCase());
    const q = parameters.find((parameter) => parameter.startsWith("q="));
    const value = q === undefined ? 1 : Number(q.slice(2));
    if (name === coding) {
      return value;
    }
    if (name === "*") {
      any = value;
    }
  }
  return any;
}

/** What the port answers to everything that is not `/ws`. `undefined` is "not found". */
export type Site = (request: Request) => Promise<Response | undefined>;

/** The files the messages carry, as the port serves them: the module that keeps them. */
interface SiteAttachments {
  read(
    id: string,
  ): Promise<{ attachment: AttachmentView; path: string } | undefined>;
}

/** Persistent versioned artifacts served under `/artifacts/<id>/v<N>/<name>`. */
export interface SiteArtifacts
  extends Partial<Pick<Artifacts, "blob" | "assetOwner">> {
  readFile(
    artifactId: string,
    version?: number,
  ): Promise<
    | { kind: ArtifactKind; version: ArtifactVersionView; path: string }
    | undefined
  >;
}

/** Where a file a message carries is asked for: `/attachments/<id>`, and nothing under it. */
const ATTACHMENT_PATH = /^\/attachments\/([^/]+)$/u;

/** Where a versioned artifact is asked for: `/artifacts/<id>/v<N>/<name>`. */
const ARTIFACT_PATH = /^\/artifacts\/([^/]+)\/v(\d+)\/([^/]+)$/u;

/**
 * Pure raster image MIME types safe to serve inline on `/artifacts/...`.
 * Explicitly excludes `image/svg+xml` so SVG can never execute scripts on the host origin.
 */
const INLINE_ARTIFACT_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

/** A name a browser can save as: ASCII where it can, the whole of it when it cannot. */
function decodedPath(url: URL): string | null {
  try {
    return decodeURIComponent(url.pathname.replace(/^\/+/u, ""));
  } catch {
    return null;
  }
}

function disposition(name: string): string {
  const ascii = name
    .replaceAll(/[^\u0020-\u007E]/gu, "_")
    .replaceAll(/["\\]/gu, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export function createSite(options: {
  dir?: string | undefined;
  version: string;
  /** The commit of the checkout this host runs from, as it was when it started; left out with none. */
  commit?: string | undefined;
  /** The upgrade under way, or how the last one ended (`upgrade/status.ts`); left out by a host that has none. */
  upgradeStatus?: (() => UpgradeStatusView | undefined) | undefined;
  verifyUpgrade?: () => Promise<{ id: string; commit: string } | undefined>;
  attachments?: SiteAttachments | undefined;
  artifacts?: SiteArtifacts | undefined;
  /** Optional origin allowlist check (used to emit `Cross-Origin-Resource-Policy: cross-origin` in dev). */
  allowedOrigin?: ((request: Request) => string | undefined) | undefined;
}): Site {
  const root = options.dir === undefined ? undefined : resolve(options.dir);

  function answer(
    file: Kept,
    type: string,
    request: Request,
    as: { encoding?: string | undefined; immutable: boolean },
  ): Response {
    const etag = `"${file.bytes.length}-${file.modified}"`;
    const headers: Record<string, string> = {
      "content-type": type,
      // Compressed copies sit beside the plain one: what is answered depends on who asks.
      vary: "accept-encoding",
      // A file named by what it holds is kept for good once fetched. Anything else is asked
      // about every time (`no-cache` is one sentence with the host, not a download): the host
      // says when the copy a browser holds is still the one on disk, and sends nothing then.
      "cache-control": as.immutable
        ? "public, max-age=31536000, immutable"
        : "no-cache",
      ...(as.immutable ? {} : { etag }),
      ...(as.encoding === undefined ? {} : { "content-encoding": as.encoding }),
    };
    const same = !as.immutable && request.headers.get("if-none-match") === etag;
    return new Response(
      request.method === "HEAD" || same ? null : new Uint8Array(file.bytes),
      {
        status: same ? 304 : 200,
        headers,
      },
    );
  }

  /** A file of the site, as this browser takes it: its compressed copy when it says it takes one. */
  async function serve(
    path: string,
    request: Request,
    immutable: boolean,
  ): Promise<Response | undefined> {
    const type = TYPES[extname(path)] ?? "application/octet-stream";
    const said = request.headers.get("accept-encoding");
    // The smallest of those it takes, whatever order a browser named them in (it lists gzip
    // first, and takes brotli all the same).
    for (const [encoding, suffix] of COPIES) {
      if ((weight(said, encoding) ?? 0) <= 0) {
        continue;
      }
      const copy = await kept(`${path}${suffix}`);
      if (copy !== undefined) {
        return answer(copy, type, request, { encoding, immutable });
      }
    }
    const plain = await kept(path);
    return plain === undefined
      ? undefined
      : answer(plain, type, request, { immutable });
  }

  async function staticAsset(
    directory: string,
    request: Request,
    url: URL,
  ): Promise<Response | undefined> {
    const relative = decodedPath(url);
    if (relative === null) {
      return new Response("not found", { status: 404 });
    }
    const target = under(directory, relative === "" ? "index.html" : relative);
    if (target === undefined) {
      return new Response("forbidden", { status: 403 });
    }
    const found = await serve(target, request, NAMED_BY_CONTENT.test(relative));
    // The page is served at every path of the app: what is not a file is a route of it. It is the
    // page, asked about every time, whatever the route is named.
    if (found !== undefined) {
      return found;
    }
    if (relative === "" || extname(relative) !== "") {
      return new Response("not found", { status: 404 });
    }
    return serve(resolve(directory, "index.html"), request, false);
  }

  async function read(request: Request): Promise<Response | undefined> {
    const url = new URL(request.url);
    // Always answered, token or not (see `access.ts`): a process manager asks this.
    if (url.pathname === "/up") {
      return new Response("ok\n", {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }
    if (url.pathname === "/version") {
      return Response.json(
        {
          name: "yuki",
          version: options.version,
          ...(options.commit === undefined ? {} : { commit: options.commit }),
        },
        { headers: { "cache-control": "no-store" } },
      );
    }
    // Whether an update is under way, or how the last one ended: read from the status file
    // (`upgrade/status.ts`), which outlives the host that writes it. No content when there was
    // none, which a client reads as nothing to wait for. The gate runs before this, and `/up` is
    // the one path it lets through without a token; the page waiting out the restart gets by on
    // what it already has (its token, or the cookie), both of which the next host keeps, as they
    // come from the data directory.
    // A file a message carries: a picture as itself, anything else as bytes to save.
    const asked = ATTACHMENT_PATH.exec(url.pathname);
    if (asked !== null && options.attachments !== undefined) {
      let id: string;
      try {
        id = decodeURIComponent(asked[1] ?? "");
      } catch {
        return new Response("not found", { status: 404 });
      }
      // No such file is 404, which has a reader take it for deleted. A file that is there and
      // could not be read is not said so: it is 500, and said.
      const unreadable = (error: unknown): Response | undefined =>
        error instanceof Refusal && error.problem.code === "unreadable"
          ? new Response("could not be read", { status: 500 })
          : undefined;
      let file: Awaited<ReturnType<SiteAttachments["read"]>>;
      let bytes: Buffer;
      try {
        file = await options.attachments.read(id);
        if (file === undefined) {
          return new Response("not found", { status: 404 });
        }
        bytes = await readFile(file.path);
      } catch (error) {
        const said = unreadable(error);
        if (said !== undefined) {
          return said;
        }
        return new Response("not found", { status: 404 });
      }
      const picture = isPictureType(file.attachment.contentType);
      return new Response(
        request.method === "HEAD" ? null : new Uint8Array(bytes),
        {
          headers: {
            "content-type": picture
              ? file.attachment.contentType
              : "application/octet-stream",
            // Never a page, and never sniffed into one: the bytes are the sender's, and this is the
            // host's own origin.
            "x-content-type-options": "nosniff",
            ...(picture
              ? {}
              : { "content-disposition": disposition(file.attachment.name) }),
            "content-length": String(bytes.byteLength),
            // An id is one file: nothing is written under it twice.
            "cache-control": "private, max-age=31536000, immutable",
          },
        },
      );
    }
    const library = /^\/artifacts\/_libs\/([\w.-]+)$/u.exec(url.pathname)?.[1];
    if (library !== undefined) {
      const file = await artifactLibrary(library);
      if (!file) {
        return new Response("not found", { status: 404 });
      }
      return new Response(
        request.method === "HEAD" ? null : new Uint8Array(file.bytes),
        {
          headers: {
            "content-type": file.contentType,
            "content-length": String(file.bytes.length),
            "x-content-type-options": "nosniff",
            "cache-control": "private, max-age=3600",
            "cross-origin-resource-policy": "same-origin",
            "content-security-policy": "default-src 'none'; sandbox",
          },
        },
      );
    }
    const blob = /^\/artifacts\/_blob\/([a-f0-9]{32})$/u.exec(
      url.pathname,
    )?.[1];
    if (
      blob !== undefined &&
      blob !== "" &&
      options.artifacts?.blob &&
      options.artifacts.assetOwner
    ) {
      const owner = options.artifacts.assetOwner(blob);
      if (owner === undefined || owner === "") {
        return new Response("not found", { status: 404 });
      }
      try {
        const asset = await options.artifacts.blob(
          owner,
          blob,
          request.method === "HEAD",
        );
        const inline =
          INLINE_ARTIFACT_IMAGE_TYPES.has(asset.contentType) ||
          /^(?:audio|video)\//u.test(asset.contentType);
        return new Response(
          request.method === "HEAD" ? null : new Uint8Array(asset.bytes),
          {
            headers: {
              "content-type": inline
                ? asset.contentType
                : "application/octet-stream",
              ...(!inline
                ? { "content-disposition": disposition(asset.name) }
                : {}),
              "content-length": String(asset.size),
              "content-security-policy": "default-src 'none'; sandbox",
              "x-content-type-options": "nosniff",
              "cross-origin-resource-policy": "same-origin",
              "referrer-policy": "no-referrer",
              "cache-control": "private, no-store",
            },
          },
        );
      } catch (error) {
        return error instanceof Refusal && error.problem.code === "not_found"
          ? new Response("not found", { status: 404 })
          : new Response("could not be read", { status: 500 });
      }
    }
    if (/^\/artifacts\/_(?:blob|libs)\//u.test(url.pathname)) {
      return new Response("not found", { status: 404 });
    }
    const artifactAsked = ARTIFACT_PATH.exec(url.pathname);
    if (artifactAsked !== null && options.artifacts !== undefined) {
      let id: string;
      let version: number;
      let requestedName: string;
      try {
        id = decodeURIComponent(artifactAsked[1] ?? "");
        requestedName = decodeURIComponent(artifactAsked[3] ?? "");
        version = Number(artifactAsked[2]);
      } catch {
        return new Response("not found", { status: 404 });
      }
      if (!Number.isInteger(version) || version < 1) {
        return new Response("not found", { status: 404 });
      }
      let file: Awaited<ReturnType<SiteArtifacts["readFile"]>>;
      let body: Uint8Array | null = null;
      let byteLength: number;
      try {
        file = await options.artifacts.readFile(id, version);
        if (file === undefined || requestedName !== file.version.filename) {
          return new Response("not found", { status: 404 });
        }
        if (request.method === "HEAD") {
          const info = await stat(file.path);
          byteLength = info.size;
        } else {
          const bytes = await readFile(file.path);
          byteLength = bytes.byteLength;
          body = new Uint8Array(bytes);
        }
      } catch (error) {
        if (error instanceof Refusal) {
          if (error.problem.code === "unreadable") {
            return new Response("could not be read", { status: 500 });
          }
          return new Response("not found", { status: 404 });
        }
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          return new Response("not found", { status: 404 });
        }
        return new Response("could not be read", { status: 500 });
      }
      const baseType = (file.version.contentType.split(";")[0] ?? "")
        .trim()
        .toLowerCase();
      const inlineRaster =
        file.kind === "image" && INLINE_ARTIFACT_IMAGE_TYPES.has(baseType);
      const crossOrigin = options.allowedOrigin?.(request) !== undefined;
      return new Response(body, {
        headers: {
          "content-type": inlineRaster ? baseType : "application/octet-stream",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "cache-control": "private, max-age=31536000, immutable",
          "cross-origin-resource-policy": crossOrigin
            ? "cross-origin"
            : "same-origin",
          ...(crossOrigin ? { vary: "origin" } : {}),
          ...(inlineRaster
            ? {}
            : {
                "content-security-policy": "default-src 'none'; sandbox",
                "content-disposition": disposition(file.version.filename),
              }),
          "content-length": String(byteLength),
        },
      });
    }
    // Whether an update is under way, or how the last one ended (`upgrade/status.ts`); nothing
    // to say is an empty answer.
    if (
      url.pathname === "/upgrade/status" ||
      url.pathname === "/upgrade/verification"
    ) {
      const status =
        url.pathname === "/upgrade/status"
          ? options.upgradeStatus?.()
          : await options.verifyUpgrade?.();
      return status === undefined
        ? new Response(null, {
            status: 204,
            headers: { "cache-control": "no-store" },
          })
        : Response.json(status, {
            headers: { "cache-control": "no-store" },
          });
    }
    return root === undefined ? undefined : staticAsset(root, request, url);
  }

  return async (request) => {
    const response =
      request.method === "GET" || request.method === "HEAD"
        ? await read(request)
        : undefined;
    return response;
  };
}
