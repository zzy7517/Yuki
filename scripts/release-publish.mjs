#!/usr/bin/env node
// Publish a single verified platform asset to the tag's GitHub Release and
// merge its structured release notes without clobbering other platforms.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { stableVersion } from "./mac-release-config.mjs";

const REPOSITORY_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u;
const COMMIT_RE = /^[0-9a-f]{40}$/u;
const META_START = "<!-- yuki-release-meta -->";
const META_END = "<!-- /yuki-release-meta -->";

export const PLATFORM_ORDER = ["macos-adhoc", "android"];

export const PLATFORMS = {
  "macos-adhoc": {
    assetName: (version) => `Yuki-${version}-universal-adhoc.zip`,
    heading: "### macOS 通用包（ad hoc）",
    note: "Apple Silicon 和 Intel 通用包。仅临时签名，未经 Apple 公证，macOS 可能阻止打开；请手动下载后续版本。",
    legacyNote:
      "Apple Silicon 和 Intel 通用包。仅临时签名，未经 Apple 公证，macOS 可能阻止打开。请手动下载后续版本。",
    soloTitle: (version) => `Yuki ${version} (macOS, ad hoc)`,
    soloPrerelease: true,
  },
  android: {
    assetName: (version) => `Yuki-${version}-android.apk`,
    heading: "### Android 安装包",
    note: "自签名 APK；客户端需连接已运行的 Yuki 主机。",
    legacyNote:
      "Android 安装包（APK，自签名；客户端需连接已运行的 Yuki 主机）。",
    soloTitle: (version) => `Yuki ${version}`,
    soloPrerelease: false,
  },
};

function escapeRegExp(text) {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

function blockPattern(startMarker, endMarker) {
  return new RegExp(
    `${escapeRegExp(startMarker)}[\\s\\S]*?${escapeRegExp(endMarker)}`,
    "gu",
  );
}

function platformMarkers(platform) {
  return {
    start: `<!-- yuki-release-platform:${platform} -->`,
    end: `<!-- /yuki-release-platform:${platform} -->`,
  };
}

export function formatBytes(bytes) {
  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error(`Invalid asset size: ${bytes}`);
  }
  const exact = `${bytes.toLocaleString("en-US")} bytes`;
  if (bytes >= 1024 * 1024) {
    return `${exact}（约 ${(bytes / (1024 * 1024)).toFixed(1)} MiB）`;
  }
  if (bytes >= 1024) {
    return `${exact}（约 ${(bytes / 1024).toFixed(1)} KiB）`;
  }
  return exact;
}

export function renderMetaBlock({ tag, commit }) {
  return [
    META_START,
    `- **Tag**：\`${tag}\``,
    `- **Commit**：\`${commit}\``,
    META_END,
  ].join("\n");
}

export function renderPlatformBlock({
  platform,
  assetName,
  sizeBytes,
  sha256,
}) {
  const spec = PLATFORMS[platform];
  if (!spec) {
    throw new Error(`Unsupported release platform: ${platform}`);
  }
  const { start, end } = platformMarkers(platform);
  return [
    start,
    spec.heading,
    `- 文件：\`${assetName}\``,
    `- 大小：${formatBytes(sizeBytes)}`,
    `- SHA-256：\`${sha256}\``,
    `- 说明：${spec.note}`,
    end,
  ].join("\n");
}

/**
 * Merge a platform's release entry into an existing Release body, preserving
 * other platforms' blocks and any custom maintainer notes.
 */
export function mergeReleaseNotes({
  existingBody = "",
  tag,
  commit,
  platform,
  assetName,
  sizeBytes,
  sha256,
}) {
  const spec = PLATFORMS[platform];
  if (!spec) {
    throw new Error(`Unsupported release platform: ${platform}`);
  }
  const normalized = (existingBody ?? "").replaceAll("\r\n", "\n");
  const blocks = new Map();
  let remainder = normalized.replace(blockPattern(META_START, META_END), "");

  for (const key of PLATFORM_ORDER) {
    const { start, end } = platformMarkers(key);
    const pattern = blockPattern(start, end);
    const matches = remainder.match(pattern);
    if (matches && matches.length > 0) {
      blocks.set(key, matches[matches.length - 1].trim());
      remainder = remainder.replace(pattern, "");
    }
  }

  const nextBlock = renderPlatformBlock({
    platform,
    assetName,
    sizeBytes,
    sha256,
  });
  blocks.set(platform, nextBlock);

  const customLines = remainder
    .split("\n")
    .filter((line) => line.trim() !== spec.legacyNote);
  const customNotes = customLines
    .join("\n")
    .replaceAll(/\n{3,}/gu, "\n\n")
    .trim();

  const sections = [renderMetaBlock({ tag, commit })];
  for (const key of PLATFORM_ORDER) {
    const block = blocks.get(key);
    if (block) {
      sections.push(block);
    }
  }
  if (customNotes) {
    sections.push(customNotes);
  }
  return sections.join("\n\n");
}

export function resolveReleaseMetadata({ existing, version, platform }) {
  const spec = PLATFORMS[platform];
  if (!spec) {
    throw new Error(`Unsupported release platform: ${platform}`);
  }
  if (!existing) {
    return {
      name: spec.soloTitle(version),
      prerelease: spec.soloPrerelease,
    };
  }
  const macSoloTitle = PLATFORMS["macos-adhoc"].soloTitle(version);
  if (platform === "android" && existing.name === macSoloTitle) {
    return {
      name: spec.soloTitle(version),
      prerelease: false,
    };
  }
  return {
    name: existing.name || spec.soloTitle(version),
    prerelease: Boolean(existing.prerelease),
  };
}

export async function publishRelease(env, request = fetch) {
  const token = (env.GITHUB_TOKEN ?? env.GH_TOKEN)?.trim();
  const repository = env.GITHUB_REPOSITORY?.trim();
  const version = env.VERSION?.trim();
  const tag = env.GITHUB_REF_NAME?.trim();
  const commit = env.COMMIT?.trim();
  const platform = env.RELEASE_PLATFORM?.trim();
  const assetPath = env.RELEASE_ASSET_PATH?.trim();

  if (!token) {
    throw new Error("Missing GITHUB_TOKEN");
  }
  if (!repository || !REPOSITORY_RE.test(repository)) {
    throw new Error(`Invalid GITHUB_REPOSITORY: ${repository}`);
  }
  if (!version || !stableVersion.test(version)) {
    throw new Error(`Invalid VERSION: ${version}`);
  }
  if (tag !== `v${version}`) {
    throw new Error(`Tag ${tag} does not match VERSION ${version}`);
  }
  if (!commit || !COMMIT_RE.test(commit)) {
    throw new Error(`Invalid COMMIT: ${commit}`);
  }
  const spec = PLATFORMS[platform];
  if (!spec) {
    throw new Error(`Unsupported RELEASE_PLATFORM: ${platform}`);
  }
  if (!assetPath) {
    throw new Error("Missing RELEASE_ASSET_PATH");
  }
  const expectedName = spec.assetName(version);
  if (basename(assetPath) !== expectedName) {
    throw new Error(
      `Expected asset named ${expectedName}, got ${basename(assetPath)}`,
    );
  }

  const bytes = readFileSync(assetPath);
  if (bytes.length === 0) {
    throw new Error(`Release asset is empty: ${assetPath}`);
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const expectedDigest = `sha256:${sha256}`;

  async function api(path, method, body, { allowStatuses = [] } = {}) {
    const upload = Buffer.isBuffer(body);
    const host = upload ? "uploads" : "api";
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (body !== undefined) {
      headers["Content-Type"] = upload
        ? "application/octet-stream"
        : "application/json";
    }
    const response = await request(
      `https://${host}.github.com/repos/${repository}${path}`,
      {
        method,
        redirect: "error",
        headers,
        body:
          body === undefined ? undefined : upload ? body : JSON.stringify(body),
      },
    );
    if (!response.ok && !allowStatuses.includes(response.status)) {
      throw new Error(`GitHub ${method} ${path}: HTTP ${response.status}`);
    }
    const payload =
      response.status === 204 ? null : await response.json().catch(() => null);
    return { status: response.status, ok: response.ok, payload };
  }

  const tagCommit = await api(`/commits/${encodeURIComponent(tag)}`, "GET");
  if (tagCommit.payload?.sha !== commit) {
    throw new Error(
      `Tag ${tag} points to ${tagCommit.payload?.sha}, expected ${commit}`,
    );
  }

  async function getReleaseByTag() {
    const result = await api(
      `/releases/tags/${encodeURIComponent(tag)}`,
      "GET",
      undefined,
      { allowStatuses: [404] },
    );
    if (result.status === 404) {
      return null;
    }
    if (!result.payload || !Number.isSafeInteger(result.payload.id)) {
      throw new Error(`Malformed GitHub release response for ${tag}`);
    }
    return result.payload;
  }

  const expectedBlock = renderPlatformBlock({
    platform,
    assetName: expectedName,
    sizeBytes: bytes.length,
    sha256,
  });

  let release = await getReleaseByTag();
  if (!release) {
    const { name, prerelease } = resolveReleaseMetadata({
      existing: null,
      version,
      platform,
    });
    const body = mergeReleaseNotes({
      existingBody: "",
      tag,
      commit,
      platform,
      assetName: expectedName,
      sizeBytes: bytes.length,
      sha256,
    });
    const created = await api(
      "/releases",
      "POST",
      {
        tag_name: tag,
        name,
        body,
        prerelease,
        draft: false,
      },
      { allowStatuses: [422] },
    );
    if (created.ok) {
      release = created.payload;
    } else {
      release = await getReleaseByTag();
      if (!release) {
        throw new Error(
          `GitHub POST /releases returned HTTP 422 and release ${tag} was not found`,
        );
      }
    }
  }

  const assets = await api(
    `/releases/${release.id}/assets?per_page=100`,
    "GET",
  );
  const existingAsset = Array.isArray(assets.payload)
    ? assets.payload.find((item) => item?.name === expectedName)
    : null;
  if (existingAsset && Number.isSafeInteger(existingAsset.id)) {
    await api(`/releases/assets/${existingAsset.id}`, "DELETE", undefined, {
      allowStatuses: [404],
    });
  }

  const uploaded = await api(
    `/releases/${release.id}/assets?name=${encodeURIComponent(expectedName)}`,
    "POST",
    bytes,
  );
  if (
    uploaded.payload?.state !== "uploaded" ||
    uploaded.payload?.name !== expectedName ||
    (uploaded.payload?.digest && uploaded.payload.digest !== expectedDigest)
  ) {
    throw new Error(`Failed to verify uploaded asset ${expectedName}`);
  }

  // Re-read after updating notes to survive concurrent edits from the sibling
  // platform workflow finishing at the same time.
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await getReleaseByTag();
    if (!current) {
      throw new Error(`Release ${tag} disappeared during publish`);
    }
    const nextBody = mergeReleaseNotes({
      existingBody: current.body ?? "",
      tag,
      commit,
      platform,
      assetName: expectedName,
      sizeBytes: bytes.length,
      sha256,
    });
    const { name, prerelease } = resolveReleaseMetadata({
      existing: current,
      version,
      platform,
    });
    if (
      (current.body ?? "") === nextBody &&
      current.name === name &&
      Boolean(current.prerelease) === prerelease
    ) {
      return current.html_url;
    }
    await api(`/releases/${current.id}`, "PATCH", {
      name,
      body: nextBody,
      prerelease,
    });
    const verified = await getReleaseByTag();
    if (verified && (verified.body ?? "").includes(expectedBlock)) {
      return verified.html_url;
    }
  }

  throw new Error(
    `Could not confirm ${platform} release notes on ${tag} after retries`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  console.log(await publishRelease(process.env));
}
