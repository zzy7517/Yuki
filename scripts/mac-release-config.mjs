export const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

// Packaging and upload share one flat directory and the same immutable URLs.
export function releaseTarget({ version, commit, repository }) {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(repository)
  ) {
    throw new Error("Expected a GitHub owner/repository");
  }
  if (!stableVersion.test(version) || !/^[0-9a-f]{40}$/u.test(commit)) {
    throw new Error("Expected a stable version and Git commit");
  }
  const tag = `v${version}-${commit}`;
  return {
    tag,
    assets: `https://github.com/${repository}/releases/download/${tag}`,
    zip: `Yuki-${version}-universal.zip`,
    archives: ["macos-aarch64", "macos-x86_64"].map((platform) => ({
      platform,
      name: `Yuki-${version}-${platform}.tar.gz`,
    })),
  };
}

export function releaseConfig({
  version,
  build,
  repository,
  publicKey,
  commit,
}) {
  if (
    !Number.isSafeInteger(build) ||
    build < 1 ||
    build > 2_147_483_647 ||
    !publicKey?.trim()
  ) {
    throw new Error("Expected a positive build and update public key");
  }
  return {
    ...releaseTarget({ version, commit, repository }),
    config: {
      version,
      build,
      updater: { github: repository, publicKey: publicKey.trim() },
    },
  };
}
