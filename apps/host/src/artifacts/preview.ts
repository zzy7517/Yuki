/** Static preview resources are resolved against one immutable version, never a workspace. */
import {
  ARTIFACT_CHUNK_BYTES,
  type ArtifactReadChunkResult,
  type ArtifactDetail,
  type ArtifactVersionView,
} from "@yuki/client-contracts";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { Refusal } from "@yuki/host-core/wire";
import type { Artifacts } from "./index";
import { compileArtifactScript, usesCompanionScripts } from "./jsx";
import { artifactLibrary } from "./libs";

const libraryPath = /^(?:(?:artifacts|a)\/)?_libs\/([\w.-]+)$/u;
const blobPath = /^(?:artifacts\/)?_blob\/([\w-]+)$/u;
const compiledScript = /\.(?:jsx|tsx|ts)$/iu;

function missing(): never {
  throw new Refusal("not_found", "No such artifact resource");
}

export function artifactVersion(
  artifacts: Artifacts,
  id: string,
  version: number,
): { detail: ArtifactDetail; view: ArtifactVersionView } {
  const detail = artifacts.get(id);
  const view = detail?.versions.find((row) => row.version === version);
  if (detail?.kind !== "html" || !view) {
    return missing();
  }
  return { detail, view };
}

/** Paths here have no authority or leading slash. Only the library and blob prefixes are virtual. */
export async function artifactResource(
  artifacts: Artifacts,
  id: string,
  version: number,
  path: string,
  moduleScript = false,
) {
  const view = artifacts.version(id, version, "html");
  const lib = libraryPath.exec(path);
  if (lib?.[1] !== undefined && lib?.[1] !== "") {
    return (await artifactLibrary(lib[1])) ?? missing();
  }
  const blob = blobPath.exec(path);
  if (blob?.[1] !== undefined && blob?.[1] !== "") {
    return artifacts.blob(id, blob[1]);
  }
  const resource = await artifacts.readPart(id, version, path);
  if (compiledScript.test(path) || moduleScript) {
    const source = resource.bytes.toString("utf8");
    const imports = usesCompanionScripts(source);
    // Native modules without package imports can keep their original ESM semantics.
    if (moduleScript && !imports && !compiledScript.test(path)) {
      return resource;
    }
    const companions = new Map<string, string>();
    if (imports) {
      for (const file of view.files ?? []) {
        if (
          file.path !== path &&
          /\.(?:[cm]?[jt]sx?|json)$/iu.test(file.path)
        ) {
          const part = await artifacts.readPart(id, version, file.path);
          companions.set(file.path, part.bytes.toString("utf8"));
        }
      }
    }
    return {
      bytes: Buffer.from(await compileArtifactScript(path, source, companions)),
      contentType: "text/javascript; charset=utf-8",
    };
  }
  return resource;
}

export async function resourceChunk(
  artifacts: Artifacts,
  id: string,
  version: number,
  path: string,
  offset: number,
  module = false,
): Promise<ArtifactReadChunkResult> {
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new Refusal("bad_args", "Invalid resource offset");
  }
  const blob = blobPath.exec(path);
  if (blob?.[1] !== undefined && blob?.[1] !== "") {
    artifacts.version(id, version, "html");
    const { chunk } = await artifacts.asset(id, {
      action: "read",
      id: blob[1],
      offset,
    });
    return chunk ?? missing();
  }
  const moduleScript = module && /\.m?js$/iu.test(path);
  if (!libraryPath.test(path) && !compiledScript.test(path) && !moduleScript) {
    return artifacts.readPartChunk(id, version, path, offset);
  }
  const { bytes, contentType } = await artifactResource(
    artifacts,
    id,
    version,
    path,
    moduleScript,
  );
  const size = bytes.length;
  const nextOffset = Math.min(size, offset + ARTIFACT_CHUNK_BYTES);
  return {
    name: path,
    contentType,
    size,
    offset,
    nextOffset,
    done: nextOffset >= size,
    data: bytes.toString("base64", offset, nextOffset),
  };
}

/** A sandboxed document works both inside the viewer shell and as a single-use
 * CDP target. Its opaque origin never receives a client bridge or shell grant. */
export function readOnlyPage(
  html: string,
  base: string,
  embedded = true,
): { policy: string; html: string } {
  // The caller creates the base, including a per-preview random path. No user-supplied URLs.
  const content = html.replaceAll(
    /(^|[\s"'(=\x60])\/(?:(?:artifacts|a)\/)?(_libs|_blob)\//gu,
    `$1${base}$2/`,
  );
  const policy = [
    "default-src 'none'",
    `base-uri ${base}`,
    "form-action 'none'",
    embedded ? "frame-ancestors 'self'" : "frame-ancestors 'none'",
    "frame-src 'none'",
    "sandbox allow-scripts allow-forms",
    "object-src 'none'",
    "worker-src 'none'",
    `script-src 'unsafe-inline' ${base}`,
    `style-src 'unsafe-inline' ${base}`,
    `font-src data: ${base}`,
    `img-src data: blob: ${base}`,
    `media-src data: blob: ${base}`,
    `connect-src ${base}`,
  ].join("; ");
  return {
    policy,
    html: `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><link rel="icon" href="data:,"><base href="${
      base
    }"><script>Object.defineProperty(window,"claude",{value:Object.freeze({use:async()=>null})})</script>${
      content
    }`,
  };
}

/** A one-use top-level URL. No host routes, credentials, persistent APIs or write handlers. */
export async function openCheckPreview(
  artifacts: Artifacts,
  id: string,
  version: number,
): Promise<{ url: string; close: () => Promise<void> }> {
  artifactVersion(artifacts, id, version);
  const page = await artifacts.readText(id, version);
  const prefix = `/${randomBytes(24).toString("hex")}/`;
  let authority = "";
  let url = "";
  let opened = false;
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    const path = req.url?.split("?")[0];
    if (
      path?.startsWith(prefix) !== true ||
      req.headers.host !== authority ||
      req.method !== "GET"
    ) {
      res.writeHead(404).end();
      return;
    }
    if (path === prefix && !opened) {
      opened = true;
      // A sandboxed iframe can be a separate renderer with its own CDP target.
      // Inspect the same read-only document directly so interception, errors and
      // layout always belong to the guarded target, including on desktop Chrome.
      const { html, policy } = readOnlyPage(page.text, url, false);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": policy,
      });
      res.end(html);
      return;
    }
    try {
      const resource = await artifactResource(
        artifacts,
        id,
        version,
        decodeURIComponent(path.slice(prefix.length)),
      );
      res.writeHead(200, {
        "Content-Type": resource.contentType,
        "Access-Control-Allow-Origin": "*",
        "Content-Security-Policy": "default-src 'none'; sandbox",
      });
      res.end(resource.bytes);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Preview port unavailable");
  }
  authority = `127.0.0.1:${address.port}`;
  url = `http://${authority}${prefix}`;
  const close = async (): Promise<void> => {
    clearTimeout(expiry);
    if (!server.listening) {
      return;
    }
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  const expiry = setTimeout(() => void close(), 90_000).unref();
  return { url, close };
}
