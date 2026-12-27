/*
 * Shared remote Git safety rules used across `@yuki/reposcan`, `@yuki/places`,
 * `@yuki/remote`, and `@yuki/host`:
 * - `isValidBranchRef`: strict `git check-ref-format` + refspec-injection guard;
 * - non-interactive SSH / external-transport CLI flags (`BatchMode=yes`,
 *   `protocol.ext.allow=never`, `credential.interactive=never`);
 * - unified remote Git failure classification (`no_git`, `timeout`, `auth`,
 *   `not_found`, `network`, `other`) and URL-credential scrubbing.
 */

export const NON_INTERACTIVE_SSH_COMMAND = "ssh -o BatchMode=yes";

export const NON_INTERACTIVE_REMOTE_GIT_ARGS = [
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "credential.interactive=never",
] as const;

/** Whether a configured `core.sshCommand` invokes `ssh` directly and accepts `-o BatchMode=yes`. */
const IS_SSH_COMMAND = /^(?:\S*\/)?ssh(?:\s|$)/u;

/** Disallowed characters in git ref names (`git check-ref-format` + whitespace/control/glob/colon). */
const INVALID_REF_CHARS = /[ ~^:?*[\\]/u;

export function hasAsciiControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) {
      return true;
    }
  }
  return false;
}

const AUTH_FAILURE_RE =
  /(?:authentication failed|could not read username|could not read password|permission denied|publickey|host key verification failed|terminal prompts disabled|invalid username or (?:password|token)|support for password authentication was removed|returned error:\s*40[13]\b|access denied|authorization failed|not authorized|could not authenticate|bad credentials|passphrase)/iu;

const NOT_FOUND_FAILURE_RE =
  /(?:repository\b[^\n]*\bnot found|\bnot found\b[^\n]*\brepository|could not find repository|does not appear to be a git repository|returned error:\s*404\b|project not found)/iu;

const NETWORK_FAILURE_RE =
  /(?:could not resolve host|connection refused|connection timed out|operation timed out|network is unreachable|no route to host|failed to connect|unable to access|ssl certificate|temporary failure in name resolution|connection reset|kex_exchange_identification|could not read from remote repository)/iu;

export type RemoteGitFailureKind =
  | "no_git"
  | "timeout"
  | "auth"
  | "not_found"
  | "network"
  | "other";

/**
 * Reject branch or ref names that cannot safely appear inside a Git refspec or ref path
 * (`git check-ref-format` rules plus no leading `-`, no `:`, no `..`, no glob/whitespace/control chars).
 */
export function isValidBranchRef(branch: string): boolean {
  if (
    branch === "" ||
    branch === "@" ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".")
  ) {
    return false;
  }
  if (branch.includes("..") || branch.includes("@{")) {
    return false;
  }
  if (hasAsciiControl(branch) || INVALID_REF_CHARS.test(branch)) {
    return false;
  }
  for (const part of branch.split("/")) {
    if (part === "" || part.startsWith(".") || part.endsWith(".lock")) {
      return false;
    }
  }
  return true;
}

/**
 * Non-interactive `core.sshCommand` git `-c` flags, preserving a user's custom
 * `core.sshCommand` (keys, jump hosts, ports) while appending `-o BatchMode=yes` when `ssh` is used.
 */
export function nonInteractiveSshCommandArgs(
  configuredSshCommand?: string,
): string[] {
  const configured = configuredSshCommand?.trim();
  if (configured === undefined || configured === "") {
    return ["-c", `core.sshCommand=${NON_INTERACTIVE_SSH_COMMAND}`];
  }
  if (IS_SSH_COMMAND.test(configured) && !/BatchMode\s*=/iu.test(configured)) {
    return ["-c", `core.sshCommand=${configured} -o BatchMode=yes`];
  }
  return [];
}

/**
 * Complete non-interactive git global `-c` arguments for network operations (`fetch`, `ls-remote`):
 * blocks `ext::` helpers, disables interactive credential helpers, and enforces SSH `BatchMode=yes`.
 */
export function nonInteractiveRemoteGitArgs(
  configuredSshCommand?: string,
): string[] {
  return [
    ...NON_INTERACTIVE_REMOTE_GIT_ARGS,
    ...nonInteractiveSshCommandArgs(configuredSshCommand),
  ];
}

/** Scrub embedded URL userinfo (`https://user:token@host` -> `https://***@host`) and bound detail length. */
export function sanitizeGitErrorDetail(said: string, maxLength = 400): string {
  return said
    .replaceAll(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/giu, "$1***@")
    .trim()
    .slice(0, maxLength);
}

/** Classify raw Git / SSH stderr output into `auth`, `not_found`, `network`, or `other`. */
export function classifyRemoteGitOutput(
  said: string,
): Exclude<RemoteGitFailureKind, "no_git" | "timeout"> {
  if (AUTH_FAILURE_RE.test(said)) {
    return "auth";
  }
  if (NOT_FOUND_FAILURE_RE.test(said)) {
    return "not_found";
  }
  if (NETWORK_FAILURE_RE.test(said)) {
    return "network";
  }
  return "other";
}

/** Classify a failed `GitReply` (`missing` / `timeout` / `refused`) into a unified `RemoteGitFailureKind`. */
export function classifyRemoteGitFailure(reply: {
  readonly why: "missing" | "timeout" | "refused";
  readonly said: string;
}): RemoteGitFailureKind {
  if (reply.why === "missing") {
    return "no_git";
  }
  if (reply.why === "timeout") {
    return "timeout";
  }
  return classifyRemoteGitOutput(reply.said);
}
