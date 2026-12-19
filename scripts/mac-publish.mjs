// Only the explicitly approved workflow step gets a token for the downloads repo.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { releaseConfig } from "./mac-release-config.mjs";

function older(tag, version) {
  const match = /^v(\d+\.\d+\.\d+)-[0-9a-f]{40}$/u.exec(tag);
  if (!match) {
    return false;
  }
  const current = match[1].split(".").map(BigInt);
  const next = version.split(".").map(BigInt);
  const i = current.findIndex((value, index) => value !== next[index]);
  return i !== -1 && current[i] < next[i];
}

export async function publish(env, output, request = fetch) {
  const {
    GITHUB_REPOSITORY: source,
    GITHUB_SHA: commit,
    YUKI_MAC_RELEASE_REPO: repository,
    YUKI_MAC_RELEASE_TOKEN: token,
    VERSION: version,
  } = env;
  if (
    !token ||
    !source ||
    !repository ||
    repository.toLowerCase() === source.toLowerCase() ||
    repository.split("/")[0] !== source.split("/")[0]
  ) {
    throw new Error("Use a separate downloads repository under the same owner");
  }
  const { tag, assets } = releaseConfig({
    version,
    commit,
    repository,
    build: Number(env.BUILD),
    publicKey: env.YUKI_MAC_UPDATE_PUBLIC,
  });
  const dir = join(output, tag);
  const files = [
    "latest.json",
    "latest.json.sig",
    `Yuki-${version}-universal.zip`,
  ];
  const hashes = new Map();
  const manifest = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
  for (const arch of ["aarch64", "x86_64"]) {
    const file = `Yuki-${version}-macos-${arch}.tar.gz`;
    if (
      manifest.version !== version ||
      manifest.platforms[`macos-${arch}`]?.url !== `${assets}/${file}`
    ) {
      throw new Error("Signed manifest does not match this release");
    }
    hashes.set(file, manifest.platforms[`macos-${arch}`].sha256);
    files.push(join(tag, file));
  }

  async function api(path, method, body) {
    const upload = Buffer.isBuffer(body);
    const host = upload ? "uploads" : "api";
    const response = await request(
      `https://${host}.github.com/repos/${repository}${path}`,
      {
        method,
        redirect: "error",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": upload
            ? "application/octet-stream"
            : "application/json",
        },
        body: upload ? body : JSON.stringify(body),
      },
    );
    if (!response.ok) {
      throw new Error(`GitHub ${method} ${path}: HTTP ${response.status}`);
    }
    return response.json();
  }

  const repo = await api("", "GET");
  if (
    repo.visibility !== "public" ||
    repo.full_name !== repository ||
    !repo.default_branch
  ) {
    throw new Error("Expected the configured public downloads repository");
  }
  // Include drafts. A failed upload must be inspected before retrying its version.
  for (let page = 1; ; page++) {
    const releases = await api(`/releases?per_page=100&page=${page}`, "GET");
    if (!releases.every((release) => older(release.tag_name, version))) {
      throw new Error(
        "Check existing releases and drafts. Use a higher version.",
      );
    }
    if (releases.length < 100) {
      break;
    }
  }

  const draft = await api("/releases", "POST", {
    tag_name: tag,
    name: `Yuki ${version}`,
    draft: true,
    target_commitish: repo.default_branch,
    body: `macOS · Apple silicon / Intel · Yuki-${version}-universal.zip`,
  });
  if (!draft.draft || !Number.isSafeInteger(draft.id)) {
    throw new Error("Expected a draft release");
  }
  const path = `/releases/${draft.id}`;
  for (const file of files) {
    const name = basename(file);
    const bytes = readFileSync(join(dir, file));
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    if (
      bytes.length === 0 ||
      (hashes.has(name) && digest !== `sha256:${hashes.get(name)}`)
    ) {
      throw new Error(`Invalid local asset ${name}`);
    }
    const asset = await api(`${path}/assets?name=${name}`, "POST", bytes);
    if (
      asset.state !== "uploaded" ||
      asset.name !== name ||
      asset.digest !== digest
    ) {
      throw new Error(`Verify draft asset ${name} before publishing`);
    }
  }
  await api(path, "PATCH", {
    draft: false,
    prerelease: false,
    make_latest: "true",
  });
  const latest = await api("/releases/latest", "GET");
  if (latest.id !== draft.id || latest.tag_name !== tag) {
    throw new Error(
      "Published but could not confirm Latest. Inspect Releases before retrying.",
    );
  }
  return latest.html_url;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  console.log(await publish(process.env, "apps/client/dist-macos"));
}
