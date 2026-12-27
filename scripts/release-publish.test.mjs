import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  formatBytes,
  mergeReleaseNotes,
  PLATFORMS,
  publishRelease,
} from "./release-publish.mjs";

const repository = "example/yuki";
const version = "0.1.4";
const tag = `v${version}`;
const commit = "a".repeat(40);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function createFakeGitHub({
  initialRelease = null,
  failCreateOnce = false,
  clobberFirstPatchWith = null,
  getReleaseStatus = null,
} = {}) {
  let release = initialRelease ? structuredClone(initialRelease) : null;
  let nextAssetId = 100;
  let createFailed = false;
  let clobbered = false;
  const calls = [];
  const base = `https://api.github.com/repos/${repository}`;
  const uploads = `https://uploads.github.com/repos/${repository}`;

  const request = (url, { method = "GET", headers, body, redirect } = {}) => {
    assert.equal(headers.Authorization, "Bearer test-token");
    assert.equal(redirect, "error");
    calls.push(`${method} ${url}`);

    if (method === "GET" && url === `${base}/commits/${tag}`) {
      return Response.json({ sha: commit });
    }
    if (method === "GET" && url === `${base}/releases/tags/${tag}`) {
      if (getReleaseStatus !== null) {
        return new Response(null, { status: getReleaseStatus });
      }
      if (!release) {
        return new Response(null, { status: 404 });
      }
      return Response.json(structuredClone(release));
    }
    if (method === "POST" && url === `${base}/releases`) {
      if (failCreateOnce && !createFailed) {
        createFailed = true;
        release = {
          id: 42,
          tag_name: tag,
          name: `Yuki ${version}`,
          body: PLATFORMS.android.legacyNote,
          prerelease: false,
          html_url: `https://github.com/${repository}/releases/tag/${tag}`,
          assets: [],
        };
        return new Response(null, { status: 422 });
      }
      const data = JSON.parse(body);
      release = {
        id: 42,
        tag_name: data.tag_name,
        name: data.name,
        body: data.body,
        prerelease: Boolean(data.prerelease),
        html_url: `https://github.com/${repository}/releases/tag/${tag}`,
        assets: [],
      };
      return Response.json(structuredClone(release), { status: 201 });
    }
    if (method === "GET" && url === `${base}/releases/42/assets?per_page=100`) {
      return Response.json(structuredClone(release.assets));
    }
    if (method === "DELETE" && url.startsWith(`${base}/releases/assets/`)) {
      const id = Number(url.split("/").pop());
      release.assets = release.assets.filter((item) => item.id !== id);
      return new Response(null, { status: 204 });
    }
    if (method === "POST" && url.startsWith(`${uploads}/releases/42/assets?`)) {
      const name = new URL(url).searchParams.get("name");
      const asset = {
        id: ++nextAssetId,
        name,
        state: "uploaded",
        digest: `sha256:${sha256(body)}`,
      };
      release.assets.push(asset);
      return Response.json(asset, { status: 201 });
    }
    if (method === "PATCH" && url === `${base}/releases/42`) {
      const data = JSON.parse(body);
      release = {
        ...release,
        name: data.name,
        body: data.body,
        prerelease: Boolean(data.prerelease),
      };
      if (clobberFirstPatchWith && !clobbered) {
        clobbered = true;
        release.body = clobberFirstPatchWith;
      }
      return Response.json(structuredClone(release));
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  };

  return {
    request,
    calls,
    getRelease: () => structuredClone(release),
  };
}

function makeAssets(t) {
  const dir = mkdtempSync(join(tmpdir(), "yuki-release-publish-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const apkBytes = Buffer.from("android-apk-bytes");
  const zipBytes = Buffer.from("macos-universal-zip-bytes");
  const apkPath = join(dir, `Yuki-${version}-android.apk`);
  const zipPath = join(dir, `Yuki-${version}-universal-adhoc.zip`);
  writeFileSync(apkPath, apkBytes);
  writeFileSync(zipPath, zipBytes);
  return { apkPath, zipPath, apkBytes, zipBytes };
}

test("formatBytes prints exact bytes and human-readable unit", () => {
  assert.equal(formatBytes(512), "512 bytes");
  assert.equal(formatBytes(2048), "2,048 bytes（约 2.0 KiB）");
  assert.equal(formatBytes(280_654_509), "280,654,509 bytes（约 267.7 MiB）");
});

test("merging Android and macOS notes is order-independent, idempotent, and preserves custom notes", () => {
  const macArgs = {
    tag,
    commit,
    platform: "macos-adhoc",
    assetName: `Yuki-${version}-universal-adhoc.zip`,
    sizeBytes: 280_654_509,
    sha256: "1".repeat(64),
  };
  const androidArgs = {
    tag,
    commit,
    platform: "android",
    assetName: `Yuki-${version}-android.apk`,
    sizeBytes: 46_372_938,
    sha256: "2".repeat(64),
  };

  const androidFirst = mergeReleaseNotes({
    existingBody: mergeReleaseNotes({ existingBody: "", ...androidArgs }),
    ...macArgs,
  });
  const macFirst = mergeReleaseNotes({
    existingBody: mergeReleaseNotes({ existingBody: "", ...macArgs }),
    ...androidArgs,
  });
  assert.equal(androidFirst, macFirst);
  assert.match(
    androidFirst,
    /### macOS 通用包（ad hoc）[\s\S]*### Android 安装包/u,
  );
  assert.match(androidFirst, new RegExp(tag, "u"));
  assert.match(androidFirst, new RegExp(commit, "u"));

  const rerun = mergeReleaseNotes({
    existingBody: androidFirst,
    ...macArgs,
    sha256: "3".repeat(64),
  });
  assert.equal(rerun.match(/### macOS 通用包（ad hoc）/gu)?.length, 1);
  assert.equal(rerun.match(/### Android 安装包/gu)?.length, 1);
  assert.match(rerun, new RegExp("3".repeat(64), "u"));
  assert.doesNotMatch(rerun, new RegExp("1".repeat(64), "u"));

  const withCustom = mergeReleaseNotes({
    existingBody: `${PLATFORMS.android.legacyNote}\n\n## 更新内容\n- 手动补充说明`,
    ...androidArgs,
  });
  assert.doesNotMatch(withCustom, /Android 安装包（APK，自签名/u);
  assert.match(withCustom, /## 更新内容\n- 手动补充说明/u);
  assert.match(withCustom, /### Android 安装包/u);
});

test("publishRelease merges notes and normalizes title regardless of finish order", async (t) => {
  const { apkPath, zipPath, apkBytes, zipBytes } = makeAssets(t);
  const baseEnv = {
    GITHUB_TOKEN: "test-token",
    GITHUB_REPOSITORY: repository,
    GITHUB_REF_NAME: tag,
    VERSION: version,
    COMMIT: commit,
  };

  // Order 1: Android finishes first, then macOS ad hoc uploads to the same release.
  const gh1 = createFakeGitHub();
  await publishRelease(
    { ...baseEnv, RELEASE_PLATFORM: "android", RELEASE_ASSET_PATH: apkPath },
    gh1.request,
  );
  await publishRelease(
    {
      ...baseEnv,
      RELEASE_PLATFORM: "macos-adhoc",
      RELEASE_ASSET_PATH: zipPath,
    },
    gh1.request,
  );

  // Order 2: macOS ad hoc finishes first (creating prerelease), then Android publishes.
  const gh2 = createFakeGitHub();
  await publishRelease(
    {
      ...baseEnv,
      RELEASE_PLATFORM: "macos-adhoc",
      RELEASE_ASSET_PATH: zipPath,
    },
    gh2.request,
  );
  assert.equal(gh2.getRelease().name, `Yuki ${version} (macOS, ad hoc)`);
  assert.equal(gh2.getRelease().prerelease, true);

  await publishRelease(
    { ...baseEnv, RELEASE_PLATFORM: "android", RELEASE_ASSET_PATH: apkPath },
    gh2.request,
  );

  const rel1 = gh1.getRelease();
  const rel2 = gh2.getRelease();
  assert.equal(rel1.name, `Yuki ${version}`);
  assert.equal(rel2.name, `Yuki ${version}`);
  assert.equal(rel1.prerelease, false);
  assert.equal(rel2.prerelease, false);
  assert.equal(rel1.body, rel2.body);
  assert.match(rel1.body, new RegExp(sha256(apkBytes), "u"));
  assert.match(rel1.body, new RegExp(sha256(zipBytes), "u"));
  assert.deepEqual(rel1.assets.map((item) => item.name).sort(), [
    `Yuki-${version}-android.apk`,
    `Yuki-${version}-universal-adhoc.zip`,
  ]);
});

test("publishRelease recovers from concurrent create 422 and clobbered PATCH", async (t) => {
  const { zipPath, zipBytes } = makeAssets(t);
  const siblingBody = mergeReleaseNotes({
    existingBody: "",
    tag,
    commit,
    platform: "android",
    assetName: `Yuki-${version}-android.apk`,
    sizeBytes: 1234,
    sha256: "4".repeat(64),
  });
  const gh = createFakeGitHub({
    failCreateOnce: true,
    clobberFirstPatchWith: siblingBody,
  });

  await publishRelease(
    {
      GITHUB_TOKEN: "test-token",
      GITHUB_REPOSITORY: repository,
      GITHUB_REF_NAME: tag,
      VERSION: version,
      COMMIT: commit,
      RELEASE_PLATFORM: "macos-adhoc",
      RELEASE_ASSET_PATH: zipPath,
    },
    gh.request,
  );

  const final = gh.getRelease();
  assert.match(final.body, /### macOS 通用包（ad hoc）/u);
  assert.match(final.body, /### Android 安装包/u);
  assert.match(final.body, new RegExp(sha256(zipBytes), "u"));
});

test("publishRelease fails closed on unexpected GitHub read errors instead of creating a duplicate", async (t) => {
  const { apkPath } = makeAssets(t);
  const gh = createFakeGitHub({ getReleaseStatus: 500 });

  await assert.rejects(
    publishRelease(
      {
        GITHUB_TOKEN: "test-token",
        GITHUB_REPOSITORY: repository,
        GITHUB_REF_NAME: tag,
        VERSION: version,
        COMMIT: commit,
        RELEASE_PLATFORM: "android",
        RELEASE_ASSET_PATH: apkPath,
      },
      gh.request,
    ),
    /HTTP 500/u,
  );
  assert.ok(!gh.calls.some((call) => call.startsWith("POST ")));
});

test("publishRelease replaces an existing asset with the same name on rerun", async (t) => {
  const { zipPath } = makeAssets(t);
  const gh = createFakeGitHub({
    initialRelease: {
      id: 42,
      tag_name: tag,
      name: `Yuki ${version}`,
      body: "## 自定义说明",
      prerelease: false,
      html_url: `https://github.com/${repository}/releases/tag/${tag}`,
      assets: [
        {
          id: 99,
          name: `Yuki-${version}-universal-adhoc.zip`,
          state: "uploaded",
        },
      ],
    },
  });

  await publishRelease(
    {
      GITHUB_TOKEN: "test-token",
      GITHUB_REPOSITORY: repository,
      GITHUB_REF_NAME: tag,
      VERSION: version,
      COMMIT: commit,
      RELEASE_PLATFORM: "macos-adhoc",
      RELEASE_ASSET_PATH: zipPath,
    },
    gh.request,
  );

  assert.ok(
    gh.calls.includes(
      `DELETE https://api.github.com/repos/${repository}/releases/assets/99`,
    ),
  );
  const final = gh.getRelease();
  assert.equal(final.assets.length, 1);
  assert.match(final.body, /## 自定义说明/u);
  assert.match(final.body, /### macOS 通用包（ad hoc）/u);
});
