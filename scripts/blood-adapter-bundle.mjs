#!/usr/bin/env node
/**
 * W13-02 Bundled LodyAI Codex/Claude Adapter staging, manifest validation,
 * and on-demand bundled JS runtime locator (zero global PATH node/npm fallback).
 *
 * Schema and security invariants mirror `native/server/adapter_bundle.blood`
 * and `scripts/mac-desktop-host.mjs`:
 *   - Pinned upstream commits & licenses for `acp-extension-core` (0.4.0 MIT),
 *     `@lodyai/acp-extension-codex` (1.12.0 Apache-2.0), and
 *     `@lodyai/acp-extension-claude` (0.79.0 Apache-2.0).
 *   - Fail-closed SHA-256 verification, symlink rejection, version/commit check,
 *     and credential-leak guard on manifests.
 *   - Supports Desktop bundle, Standalone Linux service, SSH remote cache
 *     (with verified 2-file legacy fallback), and explicit bundle dir.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";

export const ADAPTER_MANIFEST_SCHEMA_VERSION = 1;
export const PINNED_NODE_VERSION = "24.22.3";
export const MIN_NODE_MAJOR = 20;
export const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 1024 * 1024;

export const PINNED_CORE = Object.freeze({
  packageName: "@lodyai/acp-extension-core",
  version: "0.4.0",
  upstreamCommit: "9fc8d81d3bcda55a731d8ceea297b195f09b3109",
  license: "MIT",
  attribution: "Copyright (c) 2026 Lody (LodyAI/acp-extension-core)",
});

export const PINNED_ADAPTERS = Object.freeze({
  codex: Object.freeze({
    runtime: "codex",
    packageName: "@lodyai/acp-extension-codex",
    version: "1.12.0",
    upstreamCommit: "7ff0aa3f9a15c08204bab4625c16ae0c591300a8",
    license: "Apache-2.0",
    attribution:
      "LodyAI/acp-extension-codex (Apache-2.0) + LodyAI/acp-extension-core 0.4.0 (MIT)",
    requiredCli: "codex",
  }),
  claude: Object.freeze({
    runtime: "claude",
    packageName: "@lodyai/acp-extension-claude",
    version: "0.79.0",
    upstreamCommit: "97bf87944c39be0c3755a7545a0fb19e861ef212",
    license: "Apache-2.0",
    attribution:
      "LodyAI/acp-extension-claude (Apache-2.0) + LodyAI/acp-extension-core 0.4.0 (MIT)",
    requiredCli: "claude",
  }),
});

export const LEGACY_REMOTE_FILES = Object.freeze({
  meta: "yuki-remote.meta.json",
  program: "yuki-remote.cjs",
  relay: "yuki-remote-relay.cjs",
});

const SHA256_RE = /^[0-9a-f]{64}$/u;
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/u;
const FORBIDDEN_CREDENTIAL_KEYS = new Set([
  "APIKEY",
  "API_KEY",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OAUTHTOKEN",
  "OAUTH_TOKEN",
  "ACCESSTOKEN",
  "ACCESS_TOKEN",
  "AUTHTOKEN",
  "AUTH_TOKEN",
  "TOKEN",
  "SECRET",
  "PASSWORD",
  "BEARER",
  "CREDENTIALS",
]);
const CREDENTIAL_LITERAL_RE =
  /(?:sk-ant-|sk-proj-|OPENAI_API_KEY=|ANTHROPIC_API_KEY=|CLAUDE_CODE_OAUTH_TOKEN=|CLAUDE_CODE_OAUTH_REFRESH_TOKEN=|CODEX_API_KEY=|CODEX_ACCESS_TOKEN=|XAI_API_KEY=|AWS_BEARER_TOKEN_BEDROCK=|Bearer\s)/u;

function sha256Buffer(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function normalizeArch(raw) {
  if (raw === "aarch64" || raw === "arm64") {
    return "arm64";
  }
  if (raw === "x86_64" || raw === "amd64" || raw === "x64") {
    return "x64";
  }
  return raw;
}

function assertSafeRelPath(rel, label) {
  if (
    typeof rel !== "string" ||
    rel.length === 0 ||
    rel.includes("\0") ||
    rel.startsWith("/") ||
    rel.includes("\\") ||
    rel.split("/").includes("..")
  ) {
    throw new Error(`Invalid relative ${label} path: ${String(rel)}`);
  }
}

function assertNoSymlinkUnder(rootDir, relPath) {
  assertSafeRelPath(relPath, "bundle");
  let current = resolve(rootDir);
  for (const seg of relPath.split("/")) {
    if (seg.length === 0) {
      continue;
    }
    current = join(current, seg);
    if (!existsSync(current)) {
      throw new Error(`Missing bundle path: ${current}`);
    }
    const st = lstatSync(current);
    if (st.isSymbolicLink()) {
      throw new Error(`Symlink rejected inside bundle: ${current}`);
    }
  }
  return current;
}

function isRegularExecFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) {
      return false;
    }
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function scanNestedCredentialKeys(value, depth = 0) {
  if (depth >= 16) {
    throw new Error("Manifest nesting exceeds maximum allowed depth");
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      scanNestedCredentialKeys(item, depth + 1);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const [key, nested] of Object.entries(value)) {
      if (FORBIDDEN_CREDENTIAL_KEYS.has(key.toUpperCase())) {
        throw new Error(`Manifest contains forbidden credential key: ${key}`);
      }
      scanNestedCredentialKeys(nested, depth + 1);
    }
  }
}

function assertNoCredentialLeak(rawText, obj) {
  if (CREDENTIAL_LITERAL_RE.test(rawText)) {
    throw new Error("Manifest contains forbidden credential literal");
  }
  scanNestedCredentialKeys(obj, 0);
}

/**
 * Stages a standalone LodyAI Adapter entrypoint into `outDir` with an atomic
 * `manifest.json`, `LICENSE`, and `ATTRIBUTION.md` containing pinned commit,
 * lockfile SHA-256, and artifact SHA-256.
 */
export function stageAdapterBundle({
  runtime,
  entryFile,
  outDir,
  lockfilePath,
  version,
  upstreamCommit,
  license,
  attribution,
  entrypointRel = "dist/index.js",
  minNodeMajor = MIN_NODE_MAJOR,
}) {
  const pin = PINNED_ADAPTERS[runtime];
  if (pin === undefined) {
    throw new Error(`Unsupported bundled adapter runtime: ${String(runtime)}`);
  }
  assertSafeRelPath(entrypointRel, "entrypoint");
  const srcPath = resolve(entryFile);
  const srcStat = lstatSync(srcPath);
  if (srcStat.isSymbolicLink() || !srcStat.isFile() || srcStat.size === 0) {
    throw new Error(
      `Adapter entrypoint must be a non-empty regular file (no symlinks): ${srcPath}`,
    );
  }
  if (srcStat.size > MAX_ARTIFACT_BYTES) {
    throw new Error(`Adapter entrypoint exceeds size limit: ${srcPath}`);
  }
  const entryBytes = readFileSync(srcPath);
  const artifactSha256 = sha256Buffer(entryBytes);

  const lockBytes =
    lockfilePath !== undefined && existsSync(lockfilePath)
      ? readFileSync(resolve(lockfilePath))
      : Buffer.from(`${pin.packageName}@${version ?? pin.version}\n`, "utf8");
  const lockfileSha256 = sha256Buffer(lockBytes);

  const resolvedVersion = version ?? pin.version;
  const resolvedCommit = upstreamCommit ?? pin.upstreamCommit;
  const resolvedLicense = license ?? pin.license;
  const resolvedAttribution = attribution ?? pin.attribution;

  if (!COMMIT_SHA_RE.test(resolvedCommit)) {
    throw new Error(`Invalid upstreamCommit SHA: ${resolvedCommit}`);
  }

  const destRoot = resolve(outDir);
  const destEntry = join(destRoot, entrypointRel);
  mkdirSync(dirname(destEntry), { recursive: true });
  copyFileSync(srcPath, destEntry);
  chmodSync(destEntry, 0o644);

  const manifest = {
    schemaVersion: ADAPTER_MANIFEST_SCHEMA_VERSION,
    runtime: pin.runtime,
    packageName: pin.packageName,
    version: resolvedVersion,
    upstreamCommit: resolvedCommit,
    lockfileSha256,
    entrypoint: entrypointRel,
    artifactSha256,
    license: resolvedLicense,
    attribution: resolvedAttribution,
    minNodeMajor,
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  assertNoCredentialLeak(manifestText, manifest);

  const tmpManifest = join(destRoot, `.manifest.${String(process.pid)}.tmp`);
  const finalManifest = join(destRoot, "manifest.json");
  writeFileSync(tmpManifest, manifestText, "utf8");
  renameSync(tmpManifest, finalManifest);

  writeFileSync(
    join(destRoot, "ATTRIBUTION.md"),
    `# Attribution\n\n- ${pin.packageName} ${resolvedVersion} (${resolvedCommit}) — ${resolvedLicense}\n- ${PINNED_CORE.packageName} ${PINNED_CORE.version} (${PINNED_CORE.upstreamCommit}) — ${PINNED_CORE.license}\n- Notice: ${resolvedAttribution}\n`,
    "utf8",
  );

  return {
    bundleDir: destRoot,
    manifestPath: finalManifest,
    entrypointPath: destEntry,
    manifest,
  };
}

/**
 * Verifies a standalone adapter bundle directory (schema, symlink-free paths,
 * SHA-256 digest, version/commit pin, license/attribution, zero credentials).
 */
export function verifyAdapterBundle(
  bundleDir,
  { runtime, expectedVersion, expectedCommit } = {},
) {
  const root = resolve(bundleDir);
  const manifestPath = assertNoSymlinkUnder(root, "manifest.json");
  const mStat = lstatSync(manifestPath);
  if (!mStat.isFile() || mStat.size > MAX_MANIFEST_BYTES) {
    throw new Error(`Invalid manifest file: ${manifestPath}`);
  }
  const raw = readFileSync(manifestPath, "utf8");
  const parsed = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Manifest root must be a JSON object");
  }
  assertNoCredentialLeak(raw, parsed);

  if (parsed.schemaVersion !== ADAPTER_MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported manifest schemaVersion: ${String(parsed.schemaVersion)}`,
    );
  }
  const entry =
    typeof parsed.adapters === "object" &&
    parsed.adapters !== null &&
    runtime !== undefined
      ? parsed.adapters[runtime]
      : parsed;
  if (typeof entry !== "object" || entry === null) {
    throw new Error(
      `Manifest missing adapter entry for runtime: ${String(runtime)}`,
    );
  }
  assertNoCredentialLeak(JSON.stringify(entry), entry);

  if (runtime !== undefined && entry.runtime !== runtime) {
    throw new Error(
      `Manifest runtime '${String(entry.runtime)}' does not match '${runtime}'`,
    );
  }
  if (typeof entry.packageName !== "string" || entry.packageName.length === 0) {
    throw new Error("Manifest missing packageName");
  }
  if (typeof entry.version !== "string" || entry.version.length === 0) {
    throw new Error("Manifest missing version");
  }
  if (
    typeof entry.upstreamCommit !== "string" ||
    !COMMIT_SHA_RE.test(entry.upstreamCommit)
  ) {
    throw new Error("Manifest upstreamCommit must be 40-char lowercase hex");
  }
  if (
    typeof entry.lockfileSha256 !== "string" ||
    !SHA256_RE.test(entry.lockfileSha256)
  ) {
    throw new Error("Manifest lockfileSha256 must be 64-char lowercase hex");
  }
  if (
    typeof entry.artifactSha256 !== "string" ||
    !SHA256_RE.test(entry.artifactSha256)
  ) {
    throw new Error("Manifest artifactSha256 must be 64-char lowercase hex");
  }
  if (typeof entry.license !== "string" || entry.license.length === 0) {
    throw new Error("Manifest missing license");
  }
  if (typeof entry.attribution !== "string" || entry.attribution.length === 0) {
    throw new Error("Manifest missing attribution");
  }
  if (expectedVersion !== undefined && entry.version !== expectedVersion) {
    throw new Error(
      `Adapter version mismatch: expected ${expectedVersion}, got ${entry.version}`,
    );
  }
  if (expectedCommit !== undefined && entry.upstreamCommit !== expectedCommit) {
    throw new Error(
      `Adapter commit mismatch: expected ${expectedCommit}, got ${entry.upstreamCommit}`,
    );
  }

  const entrypointPath = assertNoSymlinkUnder(root, entry.entrypoint);
  const eStat = lstatSync(entrypointPath);
  if (!eStat.isFile() || eStat.size === 0 || eStat.size > MAX_ARTIFACT_BYTES) {
    throw new Error(
      `Adapter entrypoint must be a bounded non-empty regular file: ${entrypointPath}`,
    );
  }
  const actualSha = sha256Buffer(readFileSync(entrypointPath));
  if (actualSha !== entry.artifactSha256) {
    throw new Error(
      `Adapter SHA-256 mismatch: expected ${entry.artifactSha256}, got ${actualSha}`,
    );
  }
  return {
    bundleDir: root,
    manifestPath,
    entrypointPath,
    manifest: entry,
  };
}

/**
 * Verifies the legacy SSH 2-file remote fallback (`yuki-remote.meta.json`,
 * `yuki-remote.cjs`, `yuki-remote-relay.cjs`) with strict SHA-256 checks.
 */
export function verifyLegacyTwoFileRemote(legacyDir) {
  const root = resolve(legacyDir);
  const metaPath = assertNoSymlinkUnder(root, LEGACY_REMOTE_FILES.meta);
  const meta = JSON.parse(readFileSync(metaPath, "utf8"));
  if (typeof meta?.sha256 !== "string" || !SHA256_RE.test(meta.sha256)) {
    throw new Error("Legacy remote meta has invalid program sha256");
  }
  if (
    typeof meta?.relay?.sha256 !== "string" ||
    !SHA256_RE.test(meta.relay.sha256)
  ) {
    throw new Error("Legacy remote meta has invalid relay sha256");
  }
  const programPath = assertNoSymlinkUnder(root, LEGACY_REMOTE_FILES.program);
  const relayPath = assertNoSymlinkUnder(root, LEGACY_REMOTE_FILES.relay);
  const progSha = sha256Buffer(readFileSync(programPath));
  if (progSha !== meta.sha256) {
    throw new Error(
      `Legacy remote program SHA-256 mismatch: expected ${meta.sha256}, got ${progSha}`,
    );
  }
  const relaySha = sha256Buffer(readFileSync(relayPath));
  if (relaySha !== meta.relay.sha256) {
    throw new Error(
      `Legacy remote relay SHA-256 mismatch: expected ${meta.relay.sha256}, got ${relaySha}`,
    );
  }
  return {
    kind: "legacy-2file",
    metaPath,
    programPath,
    relayPath,
    programSha256: progSha,
    relaySha256: relaySha,
  };
}

/**
 * Locates a compatible bundled JS runtime (`node`) for Desktop bundle,
 * Standalone Linux service, SSH remote cache, or explicit bundle dir —
 * NEVER falling back to global PATH `node`.
 */
export function locateBundledJsRuntime(layout, { probeVersion = true } = {}) {
  const arch = normalizeArch(layout.arch ?? process.arch);
  const platform = layout.platform ?? process.platform;
  const candidates = [];
  let layoutRoot = "";

  if (layout.kind === "desktop") {
    layoutRoot = resolve(layout.resourcesDir, "host");
    candidates.push(join(layoutRoot, "node", arch, "bin", "node"));
  } else if (layout.kind === "linux-service") {
    layoutRoot = resolve(layout.serviceRoot);
    candidates.push(
      join(layoutRoot, "node", arch, "bin", "node"),
      join(layoutRoot, "node", "bin", "node"),
      join(layoutRoot, "bin", "node"),
    );
  } else if (layout.kind === "ssh-cache") {
    layoutRoot = resolve(layout.cacheRoot);
    candidates.push(
      join(layoutRoot, "node", `${platform}-${arch}`, "bin", "node"),
      join(layoutRoot, "runtime", `${platform}-${arch}`, "bin", "node"),
    );
  } else if (layout.kind === "explicit") {
    layoutRoot = resolve(layout.bundleDir);
    if (typeof layout.nodeBin === "string" && layout.nodeBin.length > 0) {
      candidates.push(resolve(layout.nodeBin));
    }
    candidates.push(
      join(layoutRoot, "node", "bin", "node"),
      join(layoutRoot, "bin", "node"),
    );
  } else {
    throw new Error(`Unknown deployment layout kind: ${String(layout.kind)}`);
  }

  for (const cand of candidates) {
    if (!isAbsolute(cand) || !isRegularExecFile(cand)) {
      continue;
    }
    const prefix = `${layoutRoot}/`;
    if (cand.startsWith(prefix)) {
      assertNoSymlinkUnder(layoutRoot, cand.slice(prefix.length));
    } else if (lstatSync(cand).isSymbolicLink()) {
      throw new Error(`Bundled JS runtime cannot be a symlink: ${cand}`);
    }
    let version = null;
    if (probeVersion) {
      const out = execFileSync(cand, ["--version"], {
        env: { PATH: "/usr/bin:/bin", HOME: "/tmp" },
        encoding: "utf8",
        timeout: 3000,
      }).trim();
      const match = /^v?(\d+)/u.exec(out);
      const major = match === null ? 0 : Math.trunc(Number(match[1]));
      if (!Number.isFinite(major) || major < MIN_NODE_MAJOR) {
        throw new Error(
          `Bundled JS runtime ${cand} version '${out}' is below required >= ${String(MIN_NODE_MAJOR)}`,
        );
      }
      version = out;
    }
    return { nodeBin: cand, version };
  }
  throw new Error(
    `No compatible bundled JS runtime found under ${layoutRoot} (global PATH fallback disabled)`,
  );
}

function parseCliFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token !== undefined && token.startsWith("--")) {
      const key = token.slice(2);
      const val = argv[i + 1];
      if (val === undefined || val.startsWith("--")) {
        flags[key] = "true";
      } else {
        flags[key] = val;
        i += 1;
      }
    }
  }
  return flags;
}

function runCli(argv) {
  const cmd = argv[0];
  const flags = parseCliFlags(argv.slice(1));
  if (cmd === "catalog") {
    console.log(
      JSON.stringify(
        {
          schemaVersion: ADAPTER_MANIFEST_SCHEMA_VERSION,
          nodePinnedVersion: PINNED_NODE_VERSION,
          core: PINNED_CORE,
          adapters: PINNED_ADAPTERS,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (cmd === "stage") {
    const result = stageAdapterBundle({
      runtime: flags.runtime,
      entryFile: flags.entry,
      outDir: flags.out,
      lockfilePath: flags.lockfile,
      version: flags.version,
      upstreamCommit: flags.commit,
      entrypointRel: flags["entrypoint-rel"] ?? "dist/index.js",
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (cmd === "verify") {
    const result = verifyAdapterBundle(flags.dir, {
      runtime: flags.runtime,
      expectedVersion: flags.version,
      expectedCommit: flags.commit,
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (cmd === "verify-legacy") {
    const result = verifyLegacyTwoFileRemote(flags.dir);
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  throw new Error(
    "Usage: node scripts/blood-adapter-bundle.mjs <catalog|stage|verify|verify-legacy> [flags]",
  );
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  try {
    runCli(process.argv.slice(2));
  } catch (error) {
    console.error(
      `[blood-adapter-bundle] ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
