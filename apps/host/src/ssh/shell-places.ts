/*
 * Daemon-less POSIX `sh -c` probing, fence output parsing, directory resolving
 * and listing, and place refusal translation for SSH hosts where `yuki-remote`
 * is not yet joined or cannot run (`ssh/hosts.ts`).
 */
import { randomBytes } from "node:crypto";
import type {
  MachinePlaceOp,
  PlaceFailure,
  PlaceListing,
  PlaceResolved,
} from "@yuki/client-contracts";
import {
  makePlaceListing,
  type ListingEntry,
  type PathRules,
} from "@yuki/places";
import { Refusal } from "@yuki/host-core/wire";
import { Deployer, type Machine } from "./deploy";
import { SshRefused, UNREADABLE } from "./failure";
import { afterFence, FENCE, isReportedPath } from "./shell-output";
import { shellQuote, type SshRun } from "./run";

/** What a host said of itself, once connected. */
export interface RemoteFacts {
  home: string;
  /** `uname -s`, lower-cased: `linux`, `darwin`, ... */
  os: string;
  git: boolean;
}

/** The most folders, and the most files, a listing reads of a host, and the most entries it looks at for them. */
const MAX_READ = 2001;
const MAX_LOOKED = 20_000;
/** What a host may call its system (`uname -s`, lower-cased); anything else was not said. */
const OS_OK = /^[a-z0-9_.-]{1,32}$/u;

/** What a machine's own failure of a place op is called here, as a page shows it (`PlaceProblem`). */
const PLACE_SAID: Record<PlaceFailure["code"], string> = {
  offline: "The SSH host is not connected right now.",
  timeout: "The SSH host did not answer in time.",
  unsupported: "That cannot be done on that SSH host.",
  not_found: "There is nothing at that path on the SSH host.",
  denied: "The SSH host did not allow that.",
  not_directory: "That path on the SSH host is not a folder.",
  exists: "There is something at that path on the SSH host already.",
  invalid: "That is not a path, or a folder's name, on the SSH host.",
  not_absolute: "That path is relative to nothing on the SSH host.",
  auth: "The SSH host could not sign in to the repository.",
  network: "The SSH host could not reach the repository.",
  repo_not_found: "The repository was not found from the SSH host.",
  cancelled: "It was stopped.",
  no_git: "Git is not installed on the SSH host.",
  gh_signed_out: "The gh on the SSH host is not signed in.",
  other: "The SSH host could not do that.",
};

/** A machine's failure as this machine's own would be thrown: the code, and what the machine said in the detail. */
export function placeRefusal(failure: PlaceFailure): Refusal {
  return new Refusal(
    failure.code,
    Object.hasOwn(PLACE_SAID, failure.code)
      ? PLACE_SAID[failure.code]
      : PLACE_SAID.other,
    failure.detail === undefined
      ? undefined
      : { detail: failure.detail.slice(0, 300) },
  );
}

/**
 * A path a host reported of itself (its home, the root of a work tree), when it is one: a POSIX
 * path, short enough to be one, with no control character in it. Else null: what a host prints
 * is anyone's, and a path is where a command is run.
 */
export function reportedPath(raw: string | undefined): string | null {
  return raw !== undefined && isReportedPath(raw) ? raw : null;
}

/** The system a host said it has (`uname -s`), lower-cased; "" when it is not a name. */
export function reportedOs(raw: string | undefined): string {
  const os = (raw ?? "").toLowerCase();
  return OS_OK.test(os) ? os : "";
}

/** A login banner or a failed command is never evidence of an empty
 * directory, missing path, or absent Git repository. */
function placeReply(run: SshRun): string[] {
  if (run.code === 3) {
    throw placeRefusal({ code: "not_found" });
  }
  if (run.code === 4) {
    throw placeRefusal({ code: "not_directory" });
  }
  if (run.code === 5) {
    throw placeRefusal({ code: "denied" });
  }
  const lines = run.code === 0 ? afterFence(run.stdout) : null;
  if (lines === null) {
    throw placeRefusal({ code: "other" });
  }
  return lines;
}

/** Build the initial POSIX `sh -c` probe script querying `home`, `os`, `git`, and `Deployer.PROBE`. */
export function buildFactsProbeScript(): string {
  return [
    `printf '%s\\n' ${shellQuote(FENCE)}`,
    `printf 'home=%s\\n' "\${HOME:-$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)}"`,
    `printf 'os=%s\\n' "$(uname -s 2>/dev/null)"`,
    String.raw`if command -v git >/dev/null 2>&1; then printf 'git=yes\n'; else printf 'git=no\n'; fi`,
    ...Deployer.PROBE,
  ].join("\n");
}

/** Parse the stdout of `buildFactsProbeScript()` into `RemoteFacts` and `Deployer.machine(lines)`. */
export function parseFactsProbeOutput(answered: SshRun): {
  facts: RemoteFacts;
  machine: Machine;
} {
  const lines = afterFence(answered.code === 0 ? answered.stdout : "") ?? [];
  const home = reportedPath(
    lines.find((line) => line.startsWith("home="))?.slice(5),
  );
  if (home === null) {
    throw new SshRefused(UNREADABLE, false);
  }
  const facts: RemoteFacts = {
    home,
    os: reportedOs(lines.find((line) => line.startsWith("os="))?.slice(3)),
    git: lines.includes("git=yes"),
  };
  return {
    facts,
    machine: Deployer.machine(lines),
  };
}

/** `resolve` of a machine walked with `sh -c` alone. */
export async function resolveShellPlace(
  rules: PathRules,
  raw: string,
  run: (script: string) => Promise<SshRun>,
): Promise<PlaceResolved> {
  const resolved = rules.resolve(raw);
  if (!resolved.ok) {
    throw new Refusal(resolved.failure.code, "that is not a path on the host");
  }
  const answered = await run(
    [
      `printf '%s\\n' ${shellQuote(FENCE)}`,
      `p=${shellQuote(resolved.path)}`,
      String.raw`if [ -d "$p" ]; then printf "d\n"; (cd -P -- "$p" >/dev/null 2>&1 && pwd -P) || true; elif [ -e "$p" ] || [ -L "$p" ]; then printf "f\n"; else printf "n\n"; fi`,
    ].join("\n"),
  );
  const lines = placeReply(answered);
  const [there] = lines;
  if (there !== "d" && there !== "f" && there !== "n") {
    throw placeRefusal({ code: "other" });
  }
  if (there !== "d") {
    if (lines.length !== 1) {
      throw placeRefusal({ code: "other" });
    }
    return {
      path: resolved.path,
      display: rules.display(resolved.path),
      exists: there === "f",
      directory: false,
    };
  }

  // Inspect raw lines after the fence (dropping at most one trailing newline)
  // so physical paths with embedded or trailing newlines cannot spoof `realPath`.
  const rawLines = answered.stdout.split("\n");
  const fenceIdx = rawLines.indexOf(FENCE);
  const rawAfter =
    fenceIdx === -1
      ? []
      : rawLines.slice(
          fenceIdx + 1,
          answered.stdout.endsWith("\n") ? -1 : undefined,
        );
  let realPath: string | undefined = undefined;
  if (rawAfter.length === 2) {
    const candidate = rawAfter[1];
    const physical = reportedPath(candidate);
    if (physical !== null) {
      realPath = physical;
    } else if (candidate?.startsWith("/") !== true) {
      throw placeRefusal({ code: "other" });
    }
  } else if (rawAfter.length > 2 && rawAfter[1]?.startsWith("/") !== true) {
    throw placeRefusal({ code: "other" });
  }
  return {
    path: resolved.path,
    display: rules.display(resolved.path),
    exists: true,
    directory: true,
    ...(realPath !== undefined ? { realPath } : {}),
  };
}

/**
 * Resolve the physical path of an existing directory over POSIX `sh -c` using a
 * per-call unique start/end fence. Returns `null` on any failure or unverified output.
 */
export async function resolveShellRealpath(
  resolvedPath: string,
  run: (script: string) => Promise<SshRun>,
): Promise<string | null> {
  const token = randomBytes(8).toString("hex");
  const startFence = `@@yuki-rp-start-${token}@@`;
  const endFence = `@@yuki-rp-end-${token}@@`;
  try {
    const answered = await run(
      [
        `p=${shellQuote(resolvedPath)}`,
        '[ -d "$p" ] || exit 1',
        'cd -P -- "$p" >/dev/null 2>&1 || exit 1',
        `printf '%s\\n' ${shellQuote(startFence)}`,
        "pwd -P || exit 1",
        `printf '%s\\n' ${shellQuote(endFence)}`,
      ].join("\n"),
    );
    if (answered.code !== 0) {
      return null;
    }
    const rawLines = answered.stdout.split("\n");
    const startIdx = rawLines.indexOf(startFence);
    if (startIdx === -1) {
      return null;
    }
    const endIdx = rawLines.indexOf(endFence, startIdx + 1);
    if (endIdx === -1) {
      return null;
    }
    const between = rawLines.slice(startIdx + 1, endIdx);
    if (between.length !== 1) {
      return null;
    }
    return reportedPath(between[0]);
  } catch {
    return null;
  }
}

/** Mirrors the marker checks in @yuki/reposcan on machines with no daemon.
 * A file named .git can point at a linked worktree's private git directory. */
const GIT_MARKERS = String.raw`
common_git_dir() {
  [ -f "$1/HEAD" ] && [ -d "$1/objects" ] && [ -d "$1/refs" ]
}
worktree_marker() {
  gd="$1/.git"
  if [ -f "$gd" ]; then
    read -r key target < "$gd" || [ -n "$target" ] || return 1
    [ "$key" = "gitdir:" ] && [ -n "$target" ] || return 1
    case "$target" in /*) gd="$target";; *) gd="$1/$target";; esac
  fi
  common_git_dir "$gd" && return 0
  [ -f "$gd/HEAD" ] && [ -f "$gd/commondir" ] || return 1
  read -r common < "$gd/commondir" || [ -n "$common" ] || return 1
  case "$common" in /*) common_git_dir "$common";; *) common_git_dir "$gd/$common";; esac
}
bare_marker() {
  common_git_dir "$1" && [ -f "$1/config" ] || return 1
  awk '
    /^[[:space:]]*\[/ { core = tolower($0) ~ /^[[:space:]]*\[core\]/ }
    core && tolower($0) ~ /^[[:space:]]*bare[[:space:]]*=/ {
      sub(/^[^=]*=/, ""); sub(/[;#].*/, ""); gsub(/[[:space:]\042\047]/, "")
      exit (tolower($0) ~ /^(false|off|0|no|)$/)
    }
  ' < "$1/config" 2>/dev/null
}
`;

/** One level of a directory on the host walked with `sh -c` alone (`listing` without daemon). */
export async function listShellPlace(
  rules: PathRules,
  raw: string | undefined,
  files: boolean,
  command: (script: string) => Promise<SshRun>,
): Promise<PlaceListing> {
  const resolved = rules.resolve(raw ?? "~");
  if (!resolved.ok) {
    throw new Refusal(resolved.failure.code, "that is not a path on the host");
  }
  const path = resolved.path;
  const run = await command(
    [
      `d=${shellQuote(path)}`,
      `w=${files ? 1 : 0}`,
      'if [ ! -e "$d" ] && [ ! -L "$d" ]; then exit 3; fi',
      'if [ ! -d "$d" ]; then exit 4; fi',
      'cd "$d" 2>/dev/null || exit 5',
      "[ -r . ] || exit 5",
      GIT_MARKERS,
      `printf '%s\\n' ${shellQuote(FENCE)}`,
      // A slash cannot occur in a name. Require this trailer to detect a
      // failed producer in POSIX shells where only the last exit status wins.
      `{ command ls -1A 2>/dev/null && printf '/ok\\n'; } | {`,
      "  complete=0",
      "  n=0; m=0; e=0; o=0",
      "  while IFS= read -r f; do",
      '    if [ "$f" = /ok ]; then complete=1; break; fi',
      `    e=$((e+1)); if [ "$e" -gt ${MAX_LOOKED} ]; then o=1; complete=1; break; fi`,
      '    if [ -d "$f" ]; then',
      `      n=$((n+1)); if [ "$n" -gt ${MAX_READ} ]; then o=1; continue; fi`,
      String.raw`      if worktree_marker "$f" || bare_marker "$f"; then printf "dg %s\n" "$f"; else printf "d %s\n" "$f"; fi`,
      '    elif [ "$w" = 1 ] && { [ -e "$f" ] || [ -L "$f" ]; }; then',
      `      m=$((m+1)); if [ "$m" -gt ${MAX_READ} ]; then o=1; continue; fi`,
      String.raw`      printf "f %s\n" "$f"`,
      "    fi",
      "  done",
      '  [ "$complete" = 1 ] || exit 1',
      String.raw`  if [ "$o" = 1 ]; then printf 'more\n'; fi`,
      "}",
    ].join("\n"),
  );
  const lines = placeReply(run);
  const more = lines.at(-1) === "more";
  const entries: ListingEntry[] = [];
  for (const line of more ? lines.slice(0, -1) : lines) {
    const match = /^(dg|d|f) ([^/]+)$/u.exec(line);
    const name = match?.[2];
    if (name === undefined || name === "." || name === "..") {
      throw placeRefusal({ code: "other" });
    }
    const type = match?.[1];
    entries.push({
      name,
      kind: type === "f" ? "file" : "directory",
      git: type === "dg",
    });
  }
  return makePlaceListing({ rules, path, entries, files, truncated: more });
}

/** Probe whether a remote directory is inside a git repository via `sh -c` when no daemon runs. */
export async function probeShellRepository(
  rules: PathRules,
  raw: string,
  command: (script: string) => Promise<SshRun>,
): Promise<{ root: string; repository: boolean }> {
  const resolved = rules.resolve(raw);
  if (!resolved.ok) {
    throw new Refusal(resolved.failure.code, "that is not a path on the host");
  }
  const run = await command(
    [
      `d=${shellQuote(resolved.path)}`,
      'if [ ! -e "$d" ] && [ ! -L "$d" ]; then exit 3; fi',
      'if [ ! -d "$d" ]; then exit 4; fi',
      'cd "$d" 2>/dev/null || exit 5',
      `printf '%s\\n' ${shellQuote(FENCE)}`,
      "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE GIT_PREFIX",
      "export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0",
      GIT_MARKERS,
      'root="$d"; repo=no',
      "if command -v git >/dev/null 2>&1; then",
      '  if r=$(git rev-parse --show-toplevel 2>/dev/null); then root="$r"; repo=yes; fi',
      "fi",
      'if [ "$repo" = no ]; then',
      '  p="$d"',
      "  while :; do",
      '    if [ -e "$p/.git" ]; then',
      '      if worktree_marker "$p"; then root="$p"; repo=yes; fi',
      "      break",
      "    fi",
      '    if bare_marker "$p"; then root="$p"; repo=yes; break; fi',
      '    [ "$p" = "/" ] && break',
      `    p="\${p%/*}"; [ -n "$p" ] || p=/`,
      "  done",
      "fi",
      `printf 'root=%s\\nrepo=%s\\n' "$root" "$repo"`,
    ].join("\n"),
  );
  const lines = placeReply(run);
  const [root, repository] = lines;
  if (
    lines.length !== 2 ||
    root?.startsWith("root=") !== true ||
    root.length === 5 ||
    (repository !== "repo=yes" && repository !== "repo=no")
  ) {
    throw placeRefusal({ code: "other" });
  }
  return {
    root: reportedPath(root.slice(5)) ?? resolved.path,
    repository: repository === "repo=yes",
  };
}

/** Dispatch daemon-less `MachinePlaceOp` (`capabilities`, `resolve`, `list`) via POSIX `sh -c`. */
export async function walkShellPlace(
  op: MachinePlaceOp,
  deps: {
    readonly facts: () => Promise<RemoteFacts>;
    readonly rules: () => Promise<PathRules>;
    readonly run: (script: string) => Promise<SshRun>;
    readonly onUnsupported: () => never;
  },
): Promise<unknown> {
  switch (op.op) {
    case "capabilities": {
      const facts = await deps.facts();
      return {
        flavor: "posix",
        home: facts.home,
        git: facts.git,
        gh: "missing",
        mkdir: false,
      };
    }
    case "resolve":
      return resolveShellPlace(await deps.rules(), op.path, deps.run);
    case "list":
      return listShellPlace(
        await deps.rules(),
        op.path,
        op.files === true,
        deps.run,
      );
    default:
      return deps.onUnsupported();
  }
}
