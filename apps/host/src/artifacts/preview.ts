/** Static preview resources are resolved against one immutable version, never a workspace. */
import {
  ARTIFACT_CHUNK_BYTES,
  type ArtifactReadChunkResult,
} from "@yuki/client-contracts";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { Refusal } from "../wire";
import type { Artifacts } from "./index";
import { compileArtifactScript } from "./jsx";
import { artifactLibrary } from "./libs";

function missing(): never {
  throw new Refusal("not_found", "No such artifact resource");
}

export function artifactVersion(
  artifacts: Artifacts,
  id: string,
  version: number,
) {
  const detail = artifacts.get(id);
  const view = detail?.versions.find((row) => row.version === version);
  if (detail?.kind !== "html" || !view) return missing();
  return { detail, view };
}

export async function artifactBlob(
  artifacts: Pick<Artifacts, "asset">,
  id: string,
  assetId: string,
) {
  const parts: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const { asset, chunk } = await artifacts.asset(id, {
      action: "read",
      id: assetId,
      offset,
    });
    if (!asset || !chunk) return missing();
    parts.push(Buffer.from(chunk.data, "base64"));
    if (chunk.done)
      return {
        bytes: Buffer.concat(parts),
        contentType: asset.contentType,
        name: asset.filename,
      };
    if (chunk.nextOffset <= offset) return missing();
    offset = chunk.nextOffset;
  }
}

/** Paths here have no authority or leading slash. Only the library and blob prefixes are virtual. */
export async function artifactResource(
  artifacts: Artifacts,
  id: string,
  version: number,
  path: string,
) {
  const { view } = artifactVersion(artifacts, id, version);
  const lib = /^(?:(?:artifacts|a)\/)?_libs\/([\w.-]+)$/.exec(path);
  if (lib?.[1]) return (await artifactLibrary(lib[1])) ?? missing();
  const blob = /^(?:artifacts\/)?_blob\/([\w-]+)$/.exec(path);
  if (blob?.[1]) return artifactBlob(artifacts, id, blob[1]);
  const resource = await artifacts.readPart(id, version, path);
  if (/\.(?:jsx|tsx|ts)$/i.test(path)) {
    const source = resource.bytes.toString("utf8");
    const companions = new Map<string, string>();
    if (/(?:from|import|require)\s*\(?\s*['"]\./.test(source)) {
      for (const file of view.files ?? []) {
        if (file.path !== path && /\.(?:[cm]?[jt]sx?|json)$/i.test(file.path)) {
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
): Promise<ArtifactReadChunkResult> {
  if (offset < 0) throw new Refusal("bad_args", "Invalid resource offset");
  const blob = /^(?:artifacts\/)?_blob\/([\w-]+)$/.exec(path);
  if (blob?.[1]) {
    artifactVersion(artifacts, id, version);
    const { chunk } = await artifacts.asset(id, {
      action: "read",
      id: blob[1],
      offset,
    });
    return chunk ?? missing();
  }
  const { bytes, contentType } = await artifactResource(
    artifacts,
    id,
    version,
    path,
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

export function previewMarkup(html: string, base: string) {
  // The caller creates the base, including a per-preview random path. No user-supplied URLs.
  const content = html.replace(
    /(^|[\s"'(=\x60])\/(?:(?:artifacts|a)\/)?(_libs|_blob)\//g,
    "$1" + base + "$2/",
  );
  return (
    '<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><base href="' +
    base +
    '">' +
    content
  );
}

export function previewPolicy(base: string): string {
  return [
    "default-src 'none'",
    "base-uri " + base,
    "form-action 'none'",
    "frame-ancestors 'none'",
    "frame-src about:",
    "object-src 'none'",
    "worker-src 'none'",
    "script-src 'unsafe-inline' " + base,
    "style-src 'unsafe-inline' " + base,
    "font-src data: " + base,
    "img-src data: blob: " + base,
    "media-src data: blob: " + base,
    "connect-src " + base,
  ].join("; ");
}

/** A one-use top-level URL. No host routes, credentials, persistent APIs or write handlers. */
export async function openCheckPreview(
  artifacts: Artifacts,
  id: string,
  version: number,
) {
  artifactVersion(artifacts, id, version);
  const page = await artifacts.readText(id, version);
  const prefix = "/" + randomBytes(24).toString("hex") + "/";
  let authority = "";
  let url = "";
  let opened = false;
  const server = createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    const path = req.url?.split("?")[0];
    if (
      !path?.startsWith(prefix) ||
      req.headers.host !== authority ||
      req.method !== "GET"
    ) {
      res.writeHead(404).end();
      return;
    }
    if (path === prefix && !opened) {
      opened = true;
      const content = previewMarkup(
        '<script>Object.defineProperty(window,"claude",{value:Object.freeze({use:async()=>null})})</script>' +
          page.text,
        url,
      )
        .replaceAll("&", "&amp;")
        .replaceAll('"', "&quot;")
        .replaceAll("<", "&lt;");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": previewPolicy(url),
      });
      res.end(
        '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><style>body,iframe{display:block;margin:0;border:0;width:100vw;height:100vh}</style><iframe sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer" srcdoc="' +
          content +
          '"></iframe>',
      );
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
  authority = "127.0.0.1:" + address.port;
  url = "http://" + authority + prefix;
  const close = async (): Promise<void> => {
    clearTimeout(expiry);
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  const expiry = setTimeout(() => void close(), 90_000).unref();
  return { url, close };
}
