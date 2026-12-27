/*
 * A skill fetched from git.
 *
 * A skill comes from a repository at a ref: the whole of it, or a folder in it. What the user
 * gives is an address, and the address is read before anything is fetched. `owner/repo` is a
 * repository of the GitHub base; a page of a repository (`…/repo/tree/<ref>/<path>`, or
 * `/blob/`) is its address, its ref and its path. What is not fetched, and not kept on the row,
 * is an address git could be made to do something else with: one that starts with `-` (an
 * option), one of its own transports (`ext::`, `fd::`: a command, not a repository), and one
 * with a password in it. In an http(s) address the user name is left out too before anything is
 * fetched, as a token typed there would otherwise be kept on the row and sent to every client.
 *
 * Git is run the way the host runs every git (`git.ts`: `@yuki/reposcan`'s `gitEnv`, a clean
 * environment and English words), and further, since this fetch is of an address a user typed:
 * no prompt of any kind can stop it (`GIT_TERMINAL_PROMPT=0`, no askpass program, `ssh` in batch
 * mode unless the user set a command of their own), no shell, the address and the ref after `--`,
 * a time on each question, and `ext::` never allowed however the machine's git is configured.
 * One commit is fetched, without tags, and checked out with symlinks off: a link in the
 * repository becomes the file holding its text, so the library never holds a link it did not
 * make. Every question is asked from a folder of this host's own, so no repository the host
 * happens to run in answers for it.
 */
import { gitEnv } from "@yuki/reposcan";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refusal } from "@yuki/host-core/wire";

/** Where a skill is fetched from: the address as it is fetched, and where the skill is in it. */
export interface Address {
  url: string;
  /** Null: the repository's own head. */
  ref: string | null;
  /** Null: the repository's top. */
  subPath: string | null;
}

const refused = (why: string): Refusal =>
  new Refusal("gitAddress", why, { detail: why });

const WITH_PASSWORD =
  "an address with a password in it is not kept: give one without, and let git's own credentials answer";

/** What no address, ref or folder may hold: what git would read as the end of its own line. */
function hasControl(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) {
      return true;
    }
  }
  return false;
}

/** A folder in a repository as the disk writes it: no backslash, NUL, empty part, `.`, or `..`. */
function folderOf(path: string): string | null {
  if (path.includes("\\") || path.includes("\0")) {
    throw refused(`a folder in a repository does not climb out of it: ${path}`);
  }
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "") {
      continue;
    }
    if (part === "." || part === "..") {
      throw refused(
        `a folder in a repository does not climb out of it: ${path}`,
      );
    }
    parts.push(part);
  }
  return parts.length === 0 ? null : parts.join("/");
}

/** The folder a path names when it is that of the skill's own file (`…/SKILL.md`): the one above it. */
const folderNotFile = (path: string | null): string | null => {
  if (path === "SKILL.md") {
    return null;
  }
  return path?.endsWith("/SKILL.md") === true
    ? folderOf(path.slice(0, -"/SKILL.md".length))
    : path;
};

/** The name a repository is called by when its skill is its top folder. */
export function repositoryName(url: string): string {
  const last =
    url
      .replace(/[?#].*$/u, "")
      .replace(/\/+$/u, "")
      .split("/")
      .pop() ?? "";
  return last.replace(/\.git$/iu, "") || "skill";
}

/**
 * The address as it is fetched, from what the user gave. A page of a repository gives its ref
 * and its folder, unless the call gave them.
 */
export function parseAddress(
  raw: string,
  githubBase: string,
  given: { ref?: string | undefined; subPath?: string | undefined } = {},
): Address {
  const address = raw.trim();
  if (address === "") {
    throw refused("the address is empty");
  }
  // Before anything is read off it: an option, or one of git's own transports, is not a repository.
  if (address.startsWith("-")) {
    throw refused("an address does not start with `-`");
  }
  const transport = /^([a-z]+)::/iu.exec(address);
  if (transport !== null) {
    throw refused(
      `${transport[1]!}:: is one of git's own transports, which run a command; a repository's address is wanted`,
    );
  }
  if (hasControl(address)) {
    throw refused("the address has a control character in it");
  }
  let url = address;
  let ref: string | null = null;
  let subPath: string | null = null;
  const page = /^(.+?)\/(?:tree|blob)\/([^/]+)(?:\/(.*))?$/u.exec(address);
  if (page?.[1] !== undefined && page[2] !== undefined) {
    // GitLab writes a page of a repository as `/<repo>/-/tree/<ref>/…`: the `/-` is its own
    // marker and not the repository's, so the fetch is not of `…/repo/-`.
    url = page[1].replace(/\/-$/u, "");
    ref = page[2];
    subPath = folderOf(page[3] ?? "");
  } else if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(address)) {
    url = `${githubBase.replace(/\/+$/u, "")}/${address}`;
  }
  if (given.ref !== undefined && given.ref.trim() !== "") {
    ref = given.ref.trim();
  }
  if (given.subPath !== undefined && given.subPath.trim() !== "") {
    subPath = folderOf(given.subPath.trim());
  }
  if (ref?.startsWith("-") === true) {
    throw refused("a ref does not start with `-`");
  }
  if (ref !== null && hasControl(ref)) {
    throw refused("the ref has a control character in it");
  }
  if (subPath !== null && hasControl(subPath)) {
    throw refused("the folder in the repository has a control character in it");
  }
  // The page of the file itself, or that path typed as the folder, is taken as the folder.
  subPath = folderNotFile(subPath);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw refused(`${url} is not an address`);
    }
    if (parsed.password !== "") {
      throw refused(WITH_PASSWORD);
    }
    // In an http(s) address what is typed as the user name is usually a token. An `ssh://` one
    // is a user, and stays.
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      parsed.username = "";
      parsed.password = "";
      url = parsed.toString();
    }
  } else if (/^[^/:@\\]+:[^/@\\]+@[^/:]+:/u.test(url)) {
    throw refused(WITH_PASSWORD);
  }
  return { url, ref, subPath };
}

/** The environment a skill is fetched in: the host's git environment, and nothing that could ask a person. */
export function fetchEnv(of: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...gitEnv(of) };
  delete env.GIT_ASKPASS;
  delete env.SSH_ASKPASS;
  delete env.GIT_SSH;
  env.GIT_TERMINAL_PROMPT = "0";
  // ssh is not to wait on a person either, unless the user set how it is run.
  if (env.GIT_SSH_COMMAND === undefined || env.GIT_SSH_COMMAND === "") {
    env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
  }
  return env;
}

/**
 * Git asked for a skill: its stdout when it answers 0; else an error carrying what it said in
 * `stderr`. `limitMs` is all the time it has.
 */
export type RunGit = (
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  limitMs: number,
) => Promise<string>;

/** What git said when it did not answer as asked: its own words, or why there are none. */
export function saidByGit(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  if (typeof stderr === "string" && stderr.trim() !== "") {
    return stderr.trim();
  }
  return error instanceof Error ? error.message : String(error);
}

/** How every git of a skill is run: a link checked out as the file holding its text, `ext::` never. */
const RULES = [
  "-c",
  "core.symlinks=false",
  "-c",
  "protocol.ext.allow=never",
] as const;

/** The question git is asked, the rules put before it. */
const asked = (args: readonly string[]): string[] => [...RULES, ...args];

/** An empty folder of this host's own, for git to run in. The caller takes it away. */
export async function scratch(): Promise<string> {
  return mkdtemp(join(tmpdir(), "yuki-skill-"));
}

/** A line of what `ls-remote` says: a commit and the ref it is at. */
const SAID = /^([0-9a-f]{40,64})\s+(\S*)$/u;

/**
 * The commit a repository's ref is at; undefined when the repository has no such ref. A name
 * may be a branch's and a tag's: the branch's is the one meant.
 */
export async function remoteHead(
  run: RunGit,
  env: NodeJS.ProcessEnv,
  url: string,
  ref: string | null,
  limitMs: number,
): Promise<string | undefined> {
  const dir = await scratch();
  try {
    const out = await run(
      asked(["ls-remote", "--", url, ref ?? "HEAD"]),
      dir,
      env,
      limitMs,
    );
    const heads = out
      .split("\n")
      .map((line) => SAID.exec(line.trim()))
      .filter((line): line is RegExpExecArray => line !== null);
    const branch = heads.find(
      (line) => line[2] === `refs/heads/${ref ?? "HEAD"}`,
    );
    return (branch ?? heads[0])?.[1];
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Fetch a repository at its ref into an empty folder and check it out: one commit, no tags,
 * links as the text they hold. Gives the commit it was fetched at. What is fetched is the
 * caller's to take away.
 */
export async function checkout(
  run: RunGit,
  env: NodeJS.ProcessEnv,
  address: Address,
  dir: string,
  limitMs: number,
): Promise<string> {
  await run(asked(["init", "--quiet"]), dir, env, limitMs);
  await run(
    asked([
      "fetch",
      "--depth",
      "1",
      "--no-tags",
      "--",
      address.url,
      address.ref ?? "HEAD",
    ]),
    dir,
    env,
    limitMs,
  );
  const commit = (
    await run(
      asked(["rev-parse", "--verify", "FETCH_HEAD^{commit}"]),
      dir,
      env,
      limitMs,
    )
  ).trim();
  await run(
    asked(["checkout", "--quiet", "--detach", "FETCH_HEAD"]),
    dir,
    env,
    limitMs,
  );
  return commit;
}
