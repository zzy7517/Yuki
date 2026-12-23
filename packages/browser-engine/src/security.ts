/**
 * Built-in EMBRACE security guardrails enforced inside the browser engine layer:
 * - Navigation URL allowlist (`http:`, `https:`, `about:blank` only; hard-blocks `file://`, `chrome://`, etc.)
 * - Attach endpoint loopback enforcement
 * - Upload file `realpath` containment within allowed workspace roots (fail-closed)
 * - Sensitive network header stripping (`authorization`, `cookie`, `set-cookie`, `proxy-authorization`)
 * - `secretTaint` read blocks and payload size/timeout caps
 */

import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve as resolvePath, sep } from "node:path";
import { BrowserEngineError } from "./errors";

export const MAX_EVALUATE_BYTES = 64 * 1024;
export const MAX_WAIT_TIMEOUT_MS = 30_000;
export const MAX_NAVIGATION_URL_LENGTH = 8192;

export const SENSITIVE_HEADER_NAMES: ReadonlySet<string> = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "set-cookie2",
  "proxy-authorization",
  "www-authenticate",
  "proxy-authenticate",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
  "x-access-token",
]);

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
]);

const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//iu;

function hasAsciiControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index);
    if (code !== undefined && (code <= 31 || code === 127)) {
      return true;
    }
  }
  return false;
}

export function validateNavigationUrl(rawUrl: string): string {
  if (rawUrl.length === 0) {
    throw new BrowserEngineError(
      "URL_BLOCKED",
      "Navigation URL must not be empty.",
    );
  }
  if (rawUrl.length > MAX_NAVIGATION_URL_LENGTH) {
    throw new BrowserEngineError(
      "URL_BLOCKED",
      `Navigation URL exceeds maximum allowed length (${String(MAX_NAVIGATION_URL_LENGTH)} chars).`,
    );
  }
  if (rawUrl !== rawUrl.trim() || hasAsciiControlChar(rawUrl)) {
    throw new BrowserEngineError(
      "URL_BLOCKED",
      "Navigation URL must not contain leading/trailing whitespace or ASCII control characters.",
    );
  }
  if (rawUrl === "about:blank") {
    return "about:blank";
  }
  if (!HTTP_SCHEME_PREFIX_RE.test(rawUrl)) {
    throw new BrowserEngineError(
      "URL_BLOCKED",
      `Blocked navigation URL "${rawUrl}". Only http://, https://, and exact about:blank are permitted.`,
    );
  }
  let parsed: URL | null = null;
  try {
    parsed = new URL(rawUrl);
  } catch (error: unknown) {
    throw new BrowserEngineError(
      "URL_BLOCKED",
      `Invalid navigation URL: ${rawUrl}`,
      { cause: error },
    );
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol !== "http:" && protocol !== "https:") {
    throw new BrowserEngineError(
      "URL_BLOCKED",
      `Blocked navigation to disallowed scheme "${protocol}". Only http:, https:, and about:blank are permitted.`,
      { details: { protocol } },
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new BrowserEngineError(
      "URL_BLOCKED",
      "Navigation URL must not include embedded credentials (user:pass@).",
    );
  }
  if (parsed.hostname.length === 0) {
    throw new BrowserEngineError(
      "URL_BLOCKED",
      `Invalid navigation URL (missing hostname): ${rawUrl}`,
    );
  }
  return parsed.href;
}

export function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

export interface ParsedAttachTarget {
  readonly kind: "http" | "ws";
  readonly url: string;
}

export function parseLoopbackAttachTarget(
  target: number | string,
): ParsedAttachTarget {
  if (typeof target === "number") {
    if (!Number.isInteger(target) || target < 1 || target > 65_535) {
      throw new BrowserEngineError(
        "ATTACH_INVALID_TARGET",
        `Invalid loopback debugging port: ${String(target)}`,
      );
    }
    return { kind: "http", url: `http://127.0.0.1:${String(target)}` };
  }
  const trimmed = target.trim();
  if (/^\d+$/u.test(trimmed)) {
    return parseLoopbackAttachTarget(Number(trimmed));
  }
  let parsed: URL | null = null;
  try {
    parsed = new URL(trimmed);
  } catch (error: unknown) {
    throw new BrowserEngineError(
      "ATTACH_INVALID_TARGET",
      `Invalid attach endpoint URL: ${trimmed}`,
      { cause: error },
    );
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new BrowserEngineError(
      "ATTACH_INVALID_TARGET",
      "Attach endpoint URL must not include embedded credentials.",
    );
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new BrowserEngineError(
      "ATTACH_INVALID_TARGET",
      `Attach endpoint must target a loopback address (127.0.0.1, localhost, or ::1), got "${parsed.hostname}".`,
      { details: { hostname: parsed.hostname } },
    );
  }
  const protocol = parsed.protocol.toLowerCase();
  if (parsed.port.length > 0) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65_535) {
      throw new BrowserEngineError(
        "ATTACH_INVALID_TARGET",
        `Invalid loopback debugging port: ${parsed.port}`,
      );
    }
  }
  if (protocol === "http:") {
    if (
      (parsed.pathname.length > 0 && parsed.pathname !== "/") ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      throw new BrowserEngineError(
        "ATTACH_INVALID_TARGET",
        `HTTP attach endpoint must not include path, query, or hash: "${trimmed}".`,
      );
    }
    return { kind: "http", url: parsed.origin };
  }
  if (protocol === "ws:") {
    return { kind: "ws", url: parsed.href };
  }
  throw new BrowserEngineError(
    "ATTACH_INVALID_TARGET",
    `Unsupported attach protocol "${protocol}". Expected http: or ws: on loopback.`,
    { details: { protocol } },
  );
}

export function assertLoopbackWebSocketUrl(wsUrl: string): string {
  const parsed = parseLoopbackAttachTarget(wsUrl);
  if (parsed.kind !== "ws") {
    throw new BrowserEngineError(
      "ATTACH_INVALID_TARGET",
      `Expected a loopback ws:// DevTools URL, got "${wsUrl}".`,
    );
  }
  return parsed.url;
}

function isPathWithinRoot(
  canonicalPath: string,
  canonicalRoot: string,
): boolean {
  const rel = relative(canonicalRoot, canonicalPath);
  if (rel.length === 0) {
    return true;
  }
  if (isAbsolute(rel)) {
    return false;
  }
  return rel !== ".." && !rel.startsWith(`..${sep}`);
}

async function resolveCandidateUploadFile(
  candidate: string,
  canonicalRoots: readonly string[],
): Promise<string> {
  if (isAbsolute(candidate)) {
    try {
      const resolved = await realpath(candidate);
      return resolved;
    } catch (error: unknown) {
      throw new BrowserEngineError(
        "UPLOAD_PATH_BLOCKED",
        `Upload rejected: file cannot be resolved (${candidate}).`,
        { cause: error },
      );
    }
  }

  let lastError: unknown = null;
  for (const canonicalRoot of canonicalRoots) {
    const joined = resolvePath(canonicalRoot, candidate);
    try {
      const resolved = await realpath(joined);
      if (isPathWithinRoot(resolved, canonicalRoot)) {
        return resolved;
      }
    } catch (error: unknown) {
      lastError = error;
    }
  }
  throw new BrowserEngineError(
    "UPLOAD_PATH_BLOCKED",
    `Upload rejected: relative path cannot be resolved inside allowed workspace roots (${candidate}).`,
    ...(lastError !== null ? [{ cause: lastError }] : []),
  );
}

export async function narrowUploadRoots(
  baseRoots: readonly string[],
  requestedRoots: readonly string[],
): Promise<readonly string[]> {
  if (baseRoots.length === 0) {
    throw new BrowserEngineError(
      "UPLOAD_PATH_BLOCKED",
      "Upload rejected: no allowed workspace root configured.",
    );
  }
  if (requestedRoots.length === 0) {
    throw new BrowserEngineError(
      "UPLOAD_PATH_BLOCKED",
      "Upload rejected: requested upload roots must not be empty.",
    );
  }

  const canonicalBase: string[] = [];
  for (const root of baseRoots) {
    try {
      canonicalBase.push(await realpath(root));
    } catch (error: unknown) {
      throw new BrowserEngineError(
        "UPLOAD_PATH_BLOCKED",
        `Upload rejected: allowed root could not be resolved (${root}).`,
        { cause: error },
      );
    }
  }

  const canonicalRequested: string[] = [];
  for (const root of requestedRoots) {
    try {
      canonicalRequested.push(await realpath(root));
    } catch (error: unknown) {
      throw new BrowserEngineError(
        "UPLOAD_PATH_BLOCKED",
        `Upload rejected: requested root could not be resolved (${root}).`,
        { cause: error },
      );
    }
  }

  const intersected = new Set<string>();
  for (const reqRoot of canonicalRequested) {
    for (const baseRoot of canonicalBase) {
      if (isPathWithinRoot(reqRoot, baseRoot)) {
        intersected.add(reqRoot);
      } else if (isPathWithinRoot(baseRoot, reqRoot)) {
        intersected.add(baseRoot);
      }
    }
  }

  if (intersected.size === 0) {
    throw new BrowserEngineError(
      "UPLOAD_PATH_BLOCKED",
      "Upload rejected: requested allowedRoots do not intersect configured workspace roots.",
    );
  }
  return [...intersected];
}

export async function validateUploadPaths(
  paths: readonly string[],
  allowedRoots: readonly string[],
): Promise<readonly string[]> {
  if (paths.length === 0) {
    throw new BrowserEngineError(
      "UPLOAD_PATH_BLOCKED",
      "Upload requires at least one file path.",
    );
  }
  if (allowedRoots.length === 0) {
    throw new BrowserEngineError(
      "UPLOAD_PATH_BLOCKED",
      "Upload rejected: no allowed workspace root configured.",
    );
  }

  const canonicalRoots: string[] = [];
  for (const root of allowedRoots) {
    try {
      const resolvedRoot = await realpath(root);
      canonicalRoots.push(resolvedRoot);
    } catch (error: unknown) {
      throw new BrowserEngineError(
        "UPLOAD_PATH_BLOCKED",
        `Upload rejected: allowed root could not be resolved (${root}).`,
        { cause: error },
      );
    }
  }

  const verifiedPaths: string[] = [];
  for (const candidate of paths) {
    if (candidate.trim().length === 0) {
      throw new BrowserEngineError(
        "UPLOAD_PATH_BLOCKED",
        "Upload rejected: empty file path.",
      );
    }
    const resolvedFile = await resolveCandidateUploadFile(
      candidate,
      canonicalRoots,
    );

    let fileInfo: Awaited<ReturnType<typeof stat>> | null = null;
    try {
      fileInfo = await stat(resolvedFile);
    } catch (error: unknown) {
      throw new BrowserEngineError(
        "UPLOAD_PATH_BLOCKED",
        `Upload rejected: file cannot be inspected (${candidate}).`,
        { cause: error },
      );
    }
    if (!fileInfo.isFile()) {
      throw new BrowserEngineError(
        "UPLOAD_PATH_BLOCKED",
        `Upload rejected: path is not a regular file (${candidate}).`,
      );
    }

    const insideAnyRoot = canonicalRoots.some((root) =>
      isPathWithinRoot(resolvedFile, root),
    );
    if (!insideAnyRoot) {
      throw new BrowserEngineError(
        "UPLOAD_PATH_BLOCKED",
        `Upload rejected: resolved path escapes allowed workspace roots (${candidate}).`,
      );
    }
    verifiedPaths.push(resolvedFile);
  }

  return verifiedPaths;
}

export function stripSensitiveHeaders(
  headers: Readonly<Record<string, unknown>> | undefined,
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  if (headers === undefined) {
    return sanitized;
  }
  for (const [key, rawValue] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_NAMES.has(key.toLowerCase())) {
      continue;
    }
    if (typeof rawValue === "string") {
      sanitized[key] = rawValue;
    } else if (typeof rawValue === "number" || typeof rawValue === "boolean") {
      sanitized[key] = String(rawValue);
    } else if (Array.isArray(rawValue)) {
      sanitized[key] = rawValue
        .filter((item): item is string => typeof item === "string")
        .join(", ");
    }
  }
  return sanitized;
}

export function assertEvaluateSize(expression: string): void {
  const bytes = Buffer.byteLength(expression, "utf8");
  if (bytes > MAX_EVALUATE_BYTES) {
    throw new BrowserEngineError(
      "EVALUATE_TOO_LARGE",
      `Evaluate expression exceeds 64 KiB limit (${String(bytes)} bytes).`,
      { details: { bytes, maxBytes: MAX_EVALUATE_BYTES } },
    );
  }
}

export function clampWaitTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined) {
    return 10_000;
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new BrowserEngineError(
      "ACTION_FAILED",
      `Wait timeout must be a positive finite number, got ${String(timeoutMs)}.`,
    );
  }
  return Math.min(Math.floor(timeoutMs), MAX_WAIT_TIMEOUT_MS);
}

export type SecretTaintOperation =
  | "evaluate"
  | "console"
  | "network"
  | "networkBody"
  | "snapshot"
  | "screenshot"
  | "wait"
  | "waitText"
  | "write";

export function assertNotSecretTainted(
  secretTaint: boolean,
  operation: SecretTaintOperation,
): void {
  if (secretTaint) {
    throw new BrowserEngineError(
      "SECRET_TAINT_BLOCKED",
      `Operation "${operation}" is blocked while secretTaint privacy protection is active.`,
      { details: { operation } },
    );
  }
}
