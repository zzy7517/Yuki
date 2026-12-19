function githubDownloads(repository) {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(repository)
  ) {
    throw new Error("Expected a GitHub owner/repository");
  }
  return `https://github.com/${repository}/releases/download`;
}

export function releaseConfig({
  version,
  build,
  feed,
  repository,
  publicKey,
  commit,
}) {
  if (
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(version) ||
    !Number.isSafeInteger(build) ||
    build < 1 ||
    build > 2_147_483_647 ||
    !/^[0-9a-f]{40}$/u.test(commit)
  ) {
    throw new Error("Expected a stable version, positive build and Git commit");
  }
  if (Boolean(feed) === Boolean(repository) || !publicKey?.trim()) {
    throw new Error("Expected one update source and an update public key");
  }
  const directory = repository
    ? githubDownloads(repository)
    : feedDirectory(feed);
  const source = repository
    ? { github: repository }
    : { url: `${directory}/latest.json` };
  const tag = `v${version}-${commit}`;
  return {
    tag,
    assets: `${directory}/${tag}`,
    config: {
      version,
      build,
      updater: { ...source, publicKey: publicKey.trim() },
    },
  };
}

function feedDirectory(feed) {
  const base = new URL(feed);
  if (
    base.protocol !== "https:" ||
    base.username ||
    base.password ||
    base.search ||
    base.hash
  ) {
    throw new Error("Expected an HTTPS feed directory");
  }
  return base.href.replace(/\/+$/u, "");
}
