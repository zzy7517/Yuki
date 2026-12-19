/**
 * Repositories typed rather than found: a URL, or `owner/repo` by HTTPS or SSH.
 *
 * The shape of the choices follows Paseo (`packages/app/src/add-project-flow/options.ts`,
 * `buildManualGithubRepositoryChoices`, commit `b24eab7`, Apache License 2.0; see `./LICENSE`).
 * What a remote is, and how a shorthand becomes a URL, is not decided here: `hosted-git-info`
 * (npm's own) reads GitHub shorthands and turns them into HTTPS or SSH remotes, and
 * `git-url-parse` reads any other remote git can clone.
 */
import gitUrlParse from "git-url-parse";
import hostedGitInfo from "hosted-git-info";

/** `owner/repo` (or `github:owner/repo`) on GitHub, when that is what was typed. */
function githubShorthand(value: string): hostedGitInfo | undefined {
  const info = hostedGitInfo.fromUrl(value.trim());
  return info?.type === "github" && info.default === "shortcut"
    ? info
    : undefined;
}

/**
 * The ways git reaches a repository itself. A remote helper (`ext::…`, `fd::…`) is not one: git
 * runs what it is told to there, and refuses it unless the user configured it; so is this.
 * (Yuki's change to eta's file: eta took any protocol git-url-parse read.)
 */
const PROTOCOLS = new Set(["https", "http", "ssh", "git", "file"]);

/** A remote git can clone, as written: `https://…`, `ssh://…`, `git@host:…`, `file://…`. */
function parsedRemote(value: string): gitUrlParse.GitUrl | undefined {
  try {
    const parsed = gitUrlParse(value.trim());
    return parsed.protocols.length > 0 && PROTOCOLS.has(parsed.protocol!)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

/** Something git can be given: a remote, or a GitHub `owner/repo`. */
export function isCloneable(value: string): boolean {
  return (
    githubShorthand(value) !== undefined || parsedRemote(value) !== undefined
  );
}

export function isGitRemote(value: string): boolean {
  return (
    githubShorthand(value) === undefined && parsedRemote(value) !== undefined
  );
}

/** The repository's directory name: the last part of its remote, without `.git`. */
export function repoName(remote: string): string {
  return (
    githubShorthand(remote)?.project ??
    parsedRemote(remote)?.name ??
    remote.trim()
  );
}

/** The URL git is given for a choice: a shorthand by the protocol chosen, a URL as it is. */
export function cloneUrlOf(url: string, protocol?: "https" | "ssh"): string {
  const shorthand = githubShorthand(url);
  if (shorthand === undefined) {
    return url.trim();
  }
  return protocol === "ssh"
    ? shorthand.ssh({ noGitPlus: true })!
    : shorthand.https({ noGitPlus: true })!;
}
