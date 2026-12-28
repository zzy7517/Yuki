import {
  MAX_BINARY_ARTIFACT_BYTES,
  MAX_TEXT_ARTIFACT_BYTES,
} from "@yuki/client-contracts";
import { decodeArtifactBytes } from "@yuki/reposcan/workspace-artifact";
import { Refusal } from "@yuki/host-core/wire";
import { isUtf8 } from "node:buffer";
import { extname } from "node:path";
import { validMediaHeader } from "../media-header";
import { sanitizeArtifactSvg } from "./svg";

const mime = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".avif", "image/avif"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".ogg", "audio/ogg"],
  [".opus", "audio/ogg"],
  [".m4a", "audio/mp4"],
  [".aac", "audio/aac"],
  [".flac", "audio/flac"],
  [".pdf", "application/pdf"],
  [".csv", "text/csv"],
  [".md", "text/markdown"],
  [".markdown", "text/markdown"],
  [".json", "application/json"],
  [".txt", "text/plain"],
]);
const assetTypes = new Set(mime.values());

export function artifactAssetMime(filename: string): string | undefined {
  return mime.get(extname(filename).toLowerCase());
}

export function decodeArtifactBase64(value: string, limit: number): Buffer {
  const data = decodeArtifactBytes(value, limit);
  if (data === "too_large") {
    throw new Refusal("artifact_too_large", "encoded file exceeds size limit");
  }
  if (data === "invalid") {
    throw new Refusal("bad_args", "file must be canonical base64");
  }
  return data;
}

export function checkedAsset(contentType: string, encoded: string): Buffer {
  if (!assetTypes.has(contentType)) {
    throw new Refusal("bad_asset_type", "unsupported asset MIME type");
  }
  const text =
    contentType.startsWith("text/") || contentType === "application/json";
  const limit =
    text || contentType === "image/svg+xml"
      ? MAX_TEXT_ARTIFACT_BYTES
      : MAX_BINARY_ARTIFACT_BYTES;
  const bytes = decodeArtifactBase64(encoded, limit);
  if (bytes.length === 0) {
    throw new Refusal("bad_asset", "empty asset");
  }
  if (contentType === "image/svg+xml") {
    const cleaned = sanitizeArtifactSvg(bytes);
    if (cleaned.length > limit) {
      throw new Refusal("artifact_too_large", "SVG exceeds size limit");
    }
    return cleaned;
  }
  if (text) {
    if (!isUtf8(bytes) || bytes.includes(0)) {
      throw new Refusal("bad_asset", "expected UTF-8 text");
    }
    if (contentType === "application/json") {
      try {
        JSON.parse(bytes.toString("utf8"));
      } catch {
        throw new Refusal("bad_asset", "expected valid JSON");
      }
    }
  } else if (!validMediaHeader(bytes, contentType)) {
    throw new Refusal("bad_asset_type", "asset bytes do not match MIME type");
  }
  return bytes;
}
