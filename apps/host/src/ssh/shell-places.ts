/*
 * Daemon-less POSIX `sh -c` probing, fence output parsing, directory resolving
 * and listing, and place refusal translation for SSH hosts where `yuki-remote`
 * is not yet joined or cannot run (`ssh/hosts.ts`).
 */
import type {
  MachinePlaceOp,
  PlaceEntry,
  PlaceFailure,
  PlaceListing,
  PlaceResolved,
} from "@yuki/client-contracts";
import type { PathRules } from "@yuki/places";
import { posix } from "node:path";
import { Refusal } from "../wire";
import { Deployer, type Machine } from "./deploy";
import { SshRefused, UNREADABLE } from "./failure";
import { shellQuote, type SshRun } from "./run";

/** What a host said of itself, once connected. */
export interface RemoteFacts {
  home: string;
  /** `uname -s`, lower-cased: `linux`, `darwin`, ... */
  os: string;
  git: boolean;
}

/** What the script prints first: an answer comes after it, a banner before it. */
export const FENCE = "@@yuki@@";

/** The most a directory may list, as `@yuki/places` lists of this machine. */
const MAX_LISTED = 1000;
/** The most folders, and the most files, a listing reads of a host, and the most entries it looks at for them. */
const MAX_READ = 2001;
const MAX_LOOKED = 20_000;
/** The most a path a host reports of itself may be long: a longer one is not a path. */
const MAX_REPORTED = 4096;
/** What a host may call its system (`uname -s`, lower-cased); anything else was not said. */
const OS_OK = /^[a-z0-9_.-]{1,32}$/;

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
    PLACE_SAID[failure.code] ?? PLACE_SAID.other!,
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
  return raw !== undefined &&
    raw.length <= MAX_REPORTED &&
    !/[\u0000-\u001f\u007f]/.test(raw) &&
    posix.isAbsolute(raw)
    ? raw
    : null;
}

/** The system a host said it has (`uname -s`), lower-cased; "" when it is not a name. */
export function reportedOs(raw: string | undefined): string {
  const os = (raw ?? "").toLowerCase();
  return OS_OK.test(os) ? os : "";
}

/** The lines after the fence: what the script said, a login banner left out. */
export function afterFence(stdout: string): string[] {
  const lines = stdout.split("\n");
  const at = lines.indexOf(FENCE);
  return at === -1 ? [] : lines.slice(at + 1).filter((line) => line !== "");
}

/** Whatever the case, the order a person reads; the raw name settles a tie (as `@yuki/places`). */
function byName(left: { name: string }, right: { name: string }): number {
  const a = left.name.toLowerCase();
  const b = right.name.toLowerCase();
  if (a !== b) return a < b ? -1 : 1;
  return left.name < right.name ? -1 : left.name > right.name ? 1 : 0;
}

/** Build the initial POSIX `sh -c` probe script querying `home`, `os`, `git`, and `Deployer.PROBE`. */
export function buildFactsProbeScript(): string {
  return [
    `printf '%s\\n' ${shellQuote(FENCE)}`,
    `printf 'home=%s\\n' "\${HOME:-$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)}"`,
    `printf 'os=%s\\n' "$(uname -s 2>/dev/null)"`,
    "if command -v git >/dev/null 2>&1; then printf 'git=yes\\n'; else printf 'git=no\\n'; fi",
    ...Deployer.PROBE,
  ].join("\n");
}

/** Parse the stdout of `buildFactsProbeScript()` into `RemoteFacts` and `Deployer.machine(lines)`. */
export function parseFactsProbeOutput(answered: SshRun): {
  facts: RemoteFacts;
  machine: Machine;
} {
  const lines = afterFence(answered.code === 0 ? answered.stdout : "");
  const home = reportedPath(
    lines.find((line) => line.startsWith("home="))?.slice(5),
  );
  if (home === null) throw new SshRefused(UNREADABLE, false);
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
  if (!resolved.ok)
    throw new Refusal(resolved.failure.code, "that is not a path on the host");
  const answered = await run(
    [
      `printf '%s\\n' ${shellQuote(FENCE)}`,
      `p=${shellQuote(resolved.path)}`,
      'if [ -d "$p" ]; then printf "d\\n"; elif [ -e "$p" ] || [ -L "$p" ]; then printf "f\\n"; else printf "n\\n"; fi',
    ].join("\n"),
  );
  const there = afterFence(answered.stdout)[0];
  return {
    path: resolved.path,
    display: rules.display(resolved.path),
    exists: there === "d" || there === "f",
    directory: there === "d",
  };
}

/** One level of a directory on the host walked with `sh -c` alone (`listing` without daemon). */
export async function listShellPlace(
  rules: PathRules,
  raw: string | undefined,
  files: boolean,
  command: (script: string) => Promise<SshRun>,
): Promise<PlaceListing> {
  const resolved = rules.resolve(raw ?? "~");
  if (!resolved.ok)
    throw new Refusal(resolved.failure.code, "that is not a path on the host");
  const path = resolved.path;
  const run = await command(
    [
      `d=${shellQuote(path)}`,
      `w=${files ? 1 : 0}`,
      'if [ ! -e "$d" ] && [ ! -L "$d" ]; then exit 3; fi',
      'if [ ! -d "$d" ]; then exit 4; fi',
      'cd "$d" 2>/dev/null || exit 5',
      "[ -r . ] || exit 5",
      `printf '%s\\n' ${shellQuote(FENCE)}`,
      "command ls -1A 2>/dev/null | {",
      "  n=0; m=0; e=0; o=0",
      "  while IFS= read -r f; do",
      `    e=$((e+1)); if [ "$e" -gt ${MAX_LOOKED} ]; then o=1; break; fi`,
      '    if [ -d "$f" ]; then',
      `      n=$((n+1)); if [ "$n" -gt ${MAX_READ} ]; then o=1; continue; fi`,
      '      if [ -e "$f/.git" ]; then printf "dg %s\\n" "$f"; else printf "d %s\\n" "$f"; fi',
      '    elif [ "$w" = 1 ] && { [ -e "$f" ] || [ -L "$f" ]; }; then',
      `      m=$((m+1)); if [ "$m" -gt ${MAX_READ} ]; then o=1; continue; fi`,
      '      printf "f %s\\n" "$f"',
      "    fi",
      "  done",
      "  if [ \"$o\" = 1 ]; then printf 'more\\n'; fi",
      "}",
    ].join("\n"),
  );
  const lines = afterFence(run.stdout);
  const more = lines.at(-1) === "more";
  const found: { name: string; git: boolean; file: boolean }[] = [];
  for (const line of more ? lines.slice(0, -1) : lines) {
    const git = line.startsWith("dg ");
    const file = !git && line.startsWith("f ");
    if (!git && !file && !line.startsWith("d ")) continue;
    found.push({ name: line.slice(git ? 3 : 2), git, file });
  }
  found.sort(
    (left, right) =>
      Number(left.file) - Number(right.file) ||
      Number(left.name.startsWith(".")) - Number(right.name.startsWith(".")) ||
      byName(left, right),
  );
  const entries: PlaceEntry[] = found.slice(0, MAX_LISTED).map((one) => {
    const at = rules.join(path, one.name);
    return {
      path: at,
      display: rules.display(at),
      name: one.name,
      ...(one.file ? { kind: "file" as const } : {}),
      hidden: one.name.startsWith("."),
      git: one.git,
      projectId: null,
    };
  });
  entries.sort(
    (left, right) =>
      Number(left.kind === "file") - Number(right.kind === "file") ||
      byName(left, right),
  );
  const parent = rules.parent(path);
  return {
    path,
    display: rules.display(path),
    parent:
      parent === null ? null : { path: parent, display: rules.display(parent) },
    crumbs: rules.crumbs(path),
    entries,
    truncated: more || found.length > MAX_LISTED,
    drives: [],
  };
}

/** Probe whether a remote directory is inside a git repository via `sh -c` when no daemon runs. */
export async function probeShellRepository(
  rules: PathRules,
  raw: string,
  command: (script: string) => Promise<SshRun>,
): Promise<{ root: string; repository: boolean }> {
  const resolved = rules.resolve(raw);
  if (!resolved.ok)
    throw new Refusal(resolved.failure.code, "that is not a path on the host");
  const run = await command(
    [
      `d=${shellQuote(resolved.path)}`,
      'if [ ! -e "$d" ] && [ ! -L "$d" ]; then exit 3; fi',
      'if [ ! -d "$d" ]; then exit 4; fi',
      'cd "$d" 2>/dev/null || exit 5',
      `printf '%s\\n' ${shellQuote(FENCE)}`,
      "unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_NAMESPACE GIT_PREFIX",
      "export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0",
      'root="$d"; repo=no',
      "if command -v git >/dev/null 2>&1; then",
      '  if r=$(git rev-parse --show-toplevel 2>/dev/null); then root="$r"; repo=yes; fi',
      "fi",
      'if [ "$repo" = no ]; then',
      '  p="$d"',
      "  while :; do",
      '    if [ -e "$p/.git" ]; then root="$p"; repo=yes; break; fi',
      '    [ "$p" = "/" ] && break',
      '    p=$(dirname -- "$p")',
      "  done",
      "fi",
      `printf 'root=%s\\nrepo=%s\\n' "$root" "$repo"`,
    ].join("\n"),
  );
  const lines = afterFence(run.stdout);
  return {
    root:
      reportedPath(lines.find((line) => line.startsWith("root="))?.slice(5)) ??
      resolved.path,
    repository: lines.includes("repo=yes"),
  };
}

/** Dispatch daemon-less `MachinePlaceOp` (`capabilities`, `resolve`, `list`) via POSIX `sh -c`. */
export async function walkShellPlace(
  op: MachinePlaceOp,
  deps: {
    readonly facts: () => Promise<RemoteFacts>;
    readonly rules: () => Promise<PathRules>;
    readonly run: (script: string) => Promise<SshRun>;
    readonly command: (script: string) => Promise<SshRun>;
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
      return await resolveShellPlace(await deps.rules(), op.path, deps.run);
    case "list":
      return await listShellPlace(
        await deps.rules(),
        op.path,
        op.files === true,
        deps.command,
      );
    default:
      return deps.onUnsupported();
  }
}
