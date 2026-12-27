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

/** Protocols allowed for cross-machine Git projects (no `file://` or external helpers). */
const REMOTE_PROTOCOLS = new Set(["https", "http", "ssh", "git"]);
const DEFAULT_PORTS: Readonly<Record<string, string>> = {
  https: "443",
  http: "80",
  ssh: "22",
  git: "9418",
};
const CASE_INSENSITIVE_HOSTS = new Set([
  "github.com",
  "gitlab.com",
  "bitbucket.org",
  "codeberg.org",
  "gitee.com",
]);
const CREDENTIAL_QUERY_RE =
  /(?:^|[?&])(token|access_token|password|passwd|secret|key|auth|oauth|private_token)=/iu;

export type GitRemoteProblem =
  | "invalid_remote"
  | "remote_has_credentials"
  | "unsupported_protocol";

export interface SanitizedGitRemote {
  /** Normalized remote URL without embedded credentials. */
  remoteUrl: string;
  /** Protocol-independent identity such as `github.com/org/repo`. */
  canonicalKey: string;
  /** Short repository name without `.git`. */
  repoName: string;
  protocol: "https" | "http" | "ssh" | "git";
}

export type SanitizeGitRemoteResult =
  | ({ ok: true } & SanitizedGitRemote)
  | { ok: false; code: GitRemoteProblem; reason: string };

/**
 * Validate and normalize a Git remote for cross-machine Git projects.
 * Rejects embedded passwords/tokens, `file://`, external helpers (`ext::`, `fd::`),
 * and option-like strings starting with `-`.
 */
export function sanitizeGitRemote(raw: string): SanitizeGitRemoteResult {
  const trimmed = raw.trim();
  if (/^(ext|fd)::/iu.test(trimmed) || /^file:/iu.test(trimmed)) {
    return {
      ok: false,
      code: "unsupported_protocol",
      reason: "Git projects require a remote HTTPS, SSH, or Git URL.",
    };
  }
  if (
    trimmed === "" ||
    trimmed.startsWith("-") ||
    /[\s\r\n\0]/u.test(trimmed)
  ) {
    return {
      ok: false,
      code: "invalid_remote",
      reason: "Enter a valid Git repository URL or GitHub owner/repo.",
    };
  }
  if (CREDENTIAL_QUERY_RE.test(trimmed)) {
    return {
      ok: false,
      code: "remote_has_credentials",
      reason:
        "Remove tokens or passwords from the repository URL; each machine uses its own Git credentials.",
    };
  }

  const shorthand = githubShorthand(trimmed);
  if (shorthand !== undefined) {
    const owner = shorthand.user.trim();
    const project = shorthand.project.trim().replace(/\.git$/iu, "");
    if (owner === "" || project === "") {
      return {
        ok: false,
        code: "invalid_remote",
        reason: "Enter a valid Git repository URL or GitHub owner/repo.",
      };
    }
    const canonicalKey = `github.com/${owner.toLowerCase()}/${project.toLowerCase()}`;
    return {
      ok: true,
      remoteUrl: `https://github.com/${owner}/${project}.git`,
      canonicalKey,
      repoName: project,
      protocol: "https",
    };
  }

  // Check explicit URL schemes before handing to git-url-parse.
  const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//iu.exec(trimmed);
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (!REMOTE_PROTOCOLS.has(scheme)) {
      return {
        ok: false,
        code: "unsupported_protocol",
        reason: "Git projects require a remote HTTPS, SSH, or Git URL.",
      };
    }
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return {
        ok: false,
        code: "invalid_remote",
        reason: "Enter a valid Git repository URL or GitHub owner/repo.",
      };
    }
    if (scheme === "http" || scheme === "https") {
      if (url.username !== "" || url.password !== "") {
        return {
          ok: false,
          code: "remote_has_credentials",
          reason:
            "Remove tokens or passwords from the repository URL; each machine uses its own Git credentials.",
        };
      }
    } else if (url.password !== "") {
      return {
        ok: false,
        code: "remote_has_credentials",
        reason:
          "Remove passwords from the SSH URL; each machine uses its own SSH keys.",
      };
    }
    const host = url.hostname.toLowerCase();
    const port =
      url.port !== "" && url.port !== DEFAULT_PORTS[scheme]
        ? `:${url.port}`
        : "";
    const rawPath = url.pathname
      .replace(/^\/+/u, "")
      .replace(/\/+$/u, "")
      .replace(/\.git$/iu, "");
    if (host === "" || rawPath === "") {
      return {
        ok: false,
        code: "invalid_remote",
        reason: "Enter a valid Git repository URL or GitHub owner/repo.",
      };
    }
    const normalizedPath = CASE_INSENSITIVE_HOSTS.has(host)
      ? rawPath.toLowerCase()
      : rawPath;
    const repo = rawPath.split("/").at(-1) ?? rawPath;
    return {
      ok: true,
      remoteUrl: trimmed.replace(/\/+$/u, ""),
      canonicalKey: `${host}${port}/${normalizedPath}`,
      repoName: repo,
      protocol: scheme as "https" | "http" | "ssh" | "git",
    };
  }

  // SCP-like SSH syntax: [user@]host:path/to/repo[.git]
  const scp =
    /^(?:([^@/:]+)(?::([^@/]*))?@)?([a-zA-Z0-9._-]+):([^?\s#]+)$/u.exec(
      trimmed,
    );
  if (scp !== null) {
    const password = scp[2];
    if (password !== undefined) {
      return {
        ok: false,
        code: "remote_has_credentials",
        reason:
          "Remove passwords from the SSH URL; each machine uses its own SSH keys.",
      };
    }
    const host = scp[3]!.toLowerCase();
    const rawPath = scp[4]!
      .replace(/^\/+/u, "")
      .replace(/\/+$/u, "")
      .replace(/\.git$/iu, "");
    if (host === "" || rawPath === "") {
      return {
        ok: false,
        code: "invalid_remote",
        reason: "Enter a valid Git repository URL or GitHub owner/repo.",
      };
    }
    const normalizedPath = CASE_INSENSITIVE_HOSTS.has(host)
      ? rawPath.toLowerCase()
      : rawPath;
    const repo = rawPath.split("/").at(-1) ?? rawPath;
    return {
      ok: true,
      remoteUrl: trimmed.replace(/\/+$/u, ""),
      canonicalKey: `${host}/${normalizedPath}`,
      repoName: repo,
      protocol: "ssh",
    };
  }

  return {
    ok: false,
    code: "invalid_remote",
    reason: "Enter a valid Git repository URL or GitHub owner/repo.",
  };
}

/** Protocol-independent canonical identity for a Git remote, or null when invalid/unsupported. */
export function canonicalRepoKey(raw: string): string | null {
  const sanitized = sanitizeGitRemote(raw);
  return sanitized.ok ? sanitized.canonicalKey : null;
}

/**
 * Derive an HTTPS or SSH clone URL from an existing remote URL or canonical key.
 * Returns null if the remote cannot be safely expressed in that protocol (e.g. non-standard port).
 */
export function remoteUrlForProtocol(
  raw: string,
  protocol: "https" | "ssh",
): string | null {
  const trimmed = raw.trim();
  const sanitized = sanitizeGitRemote(trimmed);
  let canonical: string;
  if (sanitized.ok) {
    canonical = sanitized.canonicalKey;
  } else if (/^[a-z0-9._-]+(?::\d+)?\/[^\s]+$/iu.test(trimmed)) {
    canonical = trimmed.replace(/\/+$/u, "").replace(/\.git$/iu, "");
  } else {
    return null;
  }
  const slash = canonical.indexOf("/");
  if (slash <= 0 || slash === canonical.length - 1) {
    return null;
  }
  const hostPort = canonical.slice(0, slash);
  const path = canonical.slice(slash + 1);
  if (hostPort.includes(":")) {
    return protocol === "https"
      ? `https://${hostPort}/${path}.git`
      : `ssh://git@${hostPort}/${path}.git`;
  }
  return protocol === "https"
    ? `https://${hostPort}/${path}.git`
    : `git@${hostPort}:${path}.git`;
}
