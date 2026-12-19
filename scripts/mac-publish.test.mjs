import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { publish } from "./mac-publish.mjs";

const repository = "example/downloads";
const env = {
  GITHUB_REPOSITORY: "example/source",
  GITHUB_SHA: "a".repeat(40),
  YUKI_MAC_RELEASE_REPO: repository,
  YUKI_MAC_RELEASE_TOKEN: "test-token",
  YUKI_MAC_UPDATE_PUBLIC: "test-key",
  VERSION: "1.10.0",
  BUILD: "12",
};
const tag = `v1.10.0-${env.GITHUB_SHA}`;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function fixture(
  t,
  { visibility = "public", previous = "1.9.9", failure } = {},
) {
  const output = mkdtempSync(join(tmpdir(), "mac-publish-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const dir = join(output, tag);
  mkdirSync(join(dir, tag), { recursive: true });
  const platforms = {};
  for (const arch of ["aarch64", "x86_64"]) {
    const name = `Yuki-1.10.0-macos-${arch}.tar.gz`;
    platforms[`macos-${arch}`] = {
      url: `https://github.com/${repository}/releases/download/${tag}/${name}`,
      sha256: digest("archive"),
    };
    writeFileSync(join(dir, tag, name), "archive");
  }
  writeFileSync(
    join(dir, "latest.json"),
    JSON.stringify({ version: env.VERSION, platforms }),
  );
  writeFileSync(join(dir, "latest.json.sig"), "signature");
  writeFileSync(join(dir, "Yuki-1.10.0-universal.zip"), "zip");
  writeFileSync(join(dir, "unexpected.secret"), "must never be uploaded");
  const writes = [];
  const request = (url, { method, headers, body, redirect }) => {
    assert.equal(headers.Authorization, "Bearer test-token");
    assert.equal(redirect, "error");
    const base = `https://api.github.com/repos/${repository}`;
    if (url === base) {
      return Response.json({
        full_name: repository,
        visibility,
        default_branch: "public-main",
      });
    }
    if (url === `${base}/releases?per_page=100&page=1`) {
      return Response.json(
        previous ? [{ tag_name: `v${previous}-${"b".repeat(40)}` }] : [],
      );
    }
    if (url === `${base}/releases/latest`) {
      return Response.json({
        id: failure === "stale" ? 1 : 2,
        tag_name: tag,
        html_url: "published",
      });
    }
    if (method === "PATCH") {
      writes.push("publish");
      assert.equal(url, `${base}/releases/2`);
      assert.deepEqual(JSON.parse(body), {
        draft: false,
        prerelease: false,
        make_latest: "true",
      });
      return Response.json({ id: 2 });
    }
    assert.equal(method, "POST");
    if (url === `${base}/releases`) {
      writes.push("draft");
      const release = JSON.parse(body);
      assert.equal(release.draft, true);
      assert.equal(release.target_commitish, "public-main");
      assert.equal(release.tag_name, tag);
      return Response.json({ draft: true, id: 2 });
    }
    const name = new URL(url).searchParams.get("name");
    assert.equal(
      url,
      `https://uploads.github.com/repos/${repository}/releases/2/assets?name=${name}`,
    );
    writes.push(name);
    if (failure === "upload") {
      return new Response(null, { status: 403 });
    }
    return Response.json({
      name,
      state: "uploaded",
      digest: failure === "digest" ? "bad" : `sha256:${digest(body)}`,
    });
  };
  return {
    dir,
    writes,
    run: (params = env) => publish(params, output, request),
  };
}

test("only the five verified files go to a draft before promoting Latest", async (t) => {
  for (const previous of [null, "1.9.9"]) {
    const { writes, run } = fixture(t, { previous });
    assert.equal(await run(), "published");
    assert.deepEqual(writes, [
      "draft",
      "latest.json",
      "latest.json.sig",
      "Yuki-1.10.0-universal.zip",
      "Yuki-1.10.0-macos-aarch64.tar.gz",
      "Yuki-1.10.0-macos-x86_64.tar.gz",
      "publish",
    ]);
  }
});

test("reject unsafe destinations and repeat or older versions before writing", async (t) => {
  const { run: publishTo } = fixture(t);
  for (const repo of [
    "example/Source",
    "other/downloads",
    "example/../source",
  ]) {
    await assert.rejects(
      publishTo({ ...env, YUKI_MAC_RELEASE_REPO: repo }),
      /repository/u,
    );
  }
  for (const options of [
    { visibility: "private" },
    { previous: "1.10.0" },
    { previous: "2.0.0" },
  ]) {
    const { writes, run } = fixture(t, options);
    await assert.rejects(run(), /public downloads|higher version/u);
    assert.deepEqual(writes, []);
  }
});

test("leave failed uploads, damaged or missing files unpublished", async (t) => {
  for (const failure of ["upload", "digest", "missing", "changed"]) {
    const { dir, writes, run } = fixture(t, { failure });
    if (failure === "missing") {
      rmSync(join(dir, "latest.json.sig"));
    }
    if (failure === "changed") {
      writeFileSync(
        join(dir, tag, "Yuki-1.10.0-macos-x86_64.tar.gz"),
        "broken",
      );
    }
    await assert.rejects(
      run(),
      /HTTP 403|Verify draft|ENOENT|Invalid local asset/u,
    );
    assert.ok(!writes.includes("publish"));
  }
});

test("a stale Latest response cannot report confirmed publication", async (t) => {
  const { run } = fixture(t, { failure: "stale" });
  await assert.rejects(run(), /could not confirm Latest/u);
});
