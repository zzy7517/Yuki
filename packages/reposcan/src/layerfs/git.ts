import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { CLEANUP_STATUS_ARGS, cleanupBaseRef } from "../git";
import type { GitRunner, TakingInput } from "../worktree-types";

import { type RecordOfLayer } from "./records";

export async function git(
  runner: GitRunner,
  cwd: string,
  ...args: string[]
): Promise<string> {
  const reply = await runner.ask(args, cwd, "preparing the task repository");
  if (!reply.ok) {
    throw new Error(reply.said);
  }
  return reply.stdout.trim();
}

function assertCredentialFreeRemoteUrl(url: string): void {
  if (/^[^/\s:@]+:[^/\s@]+@[^/\s:]+:/u.test(url)) {
    throw new Error(
      "Use a credential helper for the project remote before creating a snapshot",
    );
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(url)) {
    let parsed: URL | undefined = undefined;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(
        "Use a credential helper for the project remote before creating a snapshot",
      );
    }
    if (
      (parsed.username && parsed.protocol !== "ssh:") ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error(
        "Use a credential helper for the project remote before creating a snapshot",
      );
    }
  }
}

export interface ValidatedRemote {
  readonly name: string;
  readonly url: string;
}

/**
 * Inspect and validate EVERY configured remote URL (`url` and `pushurl`) in `source` so
 * non-`origin` remotes cannot smuggle plaintext credentials, and return all configured remotes
 * so non-`origin` repositories (e.g. `upstream` or multi-remote checkouts) stay configured inside
 * the mounted LayerFS workspace.
 */
export async function validatedRemotesOf(
  runner: GitRunner,
  source: string,
): Promise<ValidatedRemote[]> {
  const rawConfigs = await runner.ask(
    ["config", "--get-regexp", String.raw`^remote\..*\.(url|pushurl)$`],
    source,
    "reading project remote URLs",
  );
  if (rawConfigs.ok) {
    for (const line of rawConfigs.stdout.split(/\r?\n/u)) {
      if (line === "") {
        continue;
      }
      const sepIdx = line.indexOf(" ");
      if (sepIdx === -1) {
        continue;
      }
      const value = line.slice(sepIdx + 1).trim();
      if (value !== "") {
        assertCredentialFreeRemoteUrl(value);
      }
    }
  } else if (!(rawConfigs.why === "refused" && rawConfigs.exitCode === 1)) {
    throw new Error(rawConfigs.said);
  }

  const namesOut = await git(runner, source, "remote");
  const names = namesOut
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((name) => /^[\w.][\w.-]*$/u.test(name));
  const remotes: ValidatedRemote[] = [];
  for (const name of names) {
    const urlsReply = await runner.ask(
      ["config", "--get-all", `remote.${name}.url`],
      source,
      `reading remote.${name}.url`,
    );
    if (!urlsReply.ok) {
      continue;
    }
    const urls = urlsReply.stdout
      .split(/\r?\n/u)
      .map((u) => u.trim())
      .filter((u) => u !== "");
    for (const url of urls) {
      assertCredentialFreeRemoteUrl(url);
    }
    const primaryUrl = urls[0];
    if (primaryUrl !== undefined) {
      remotes.push({ name, url: primaryUrl });
    }
  }
  return remotes;
}

/** Sync `refs/remotes/<name>/HEAD` symbolic refs for all remotes present in `source` (not just `origin`). */
export async function syncDefaultRemoteHeads(
  runner: GitRunner,
  source: string,
  target: string,
): Promise<void> {
  const reply = await runner.ask(
    ["for-each-ref", "--format=%(refname)%09%(symref)", "refs/remotes"],
    source,
    "reading default remote branches",
  );
  if (!reply.ok) {
    return;
  }
  for (const line of reply.stdout.split(/\r?\n/u)) {
    if (line === "") {
      continue;
    }
    const [ref, symref] = line.split("\t");
    if (
      ref === undefined ||
      ref === "" ||
      symref === undefined ||
      symref === ""
    ) {
      continue;
    }
    const match = /^refs\/remotes\/([^/\s]+)\/HEAD$/u.exec(ref);
    if (match === null) {
      continue;
    }
    const remoteName = match[1];
    if (remoteName === undefined) {
      continue;
    }
    if (
      symref.startsWith(`refs/remotes/${remoteName}/`) &&
      !/\s/u.test(symref)
    ) {
      await git(runner, target, "symbolic-ref", ref, symref);
    }
  }
}

/** Recreate only the verified revision, project identity and credential-free remotes. */
export async function initializeLayerCheckout(
  runner: GitRunner,
  path: string,
  layer: RecordOfLayer,
): Promise<void> {
  const metadata = await lstat(join(path, ".git"));
  if (!metadata.isDirectory()) {
    throw new Error("Workspace base changed during creation");
  }
  if (layer.sync === true) {
    await git(
      runner,
      path,
      "fetch",
      "--quiet",
      "--prune",
      "--no-tags",
      "--no-write-fetch-head",
      "--no-recurse-submodules",
      "--",
      await git(runner, layer.source, "rev-parse", "--show-toplevel"),
      layer.sha,
      "+refs/remotes/*:refs/remotes/*",
    );
    await syncDefaultRemoteHeads(runner, layer.source, path);
    if ((await git(runner, path, "rev-parse", "HEAD")) !== layer.sha) {
      await git(runner, path, "checkout", "--detach", "-q", layer.sha);
    }
  }
  if ((await git(runner, path, "rev-parse", "HEAD")) !== layer.sha) {
    throw new Error("Workspace base changed during creation");
  }
  const current = await git(runner, path, "branch", "--show-current");
  if (current === "") {
    await git(runner, path, "switch", "-c", layer.branch);
  } else if (current !== layer.branch) {
    throw new Error("Unexpected task branch");
  }
  // A project may have its own author identity. Never copy the whole config (hooks, tokens).
  for (const key of ["user.name", "user.email"]) {
    const identity = await runner.ask(
      ["config", "--local", "--get", key],
      layer.source,
      "reading Git identity",
    );
    if (identity.ok) {
      await git(runner, path, "config", "--local", key, identity.stdout.trim());
    }
  }
  const remotes = await validatedRemotesOf(runner, layer.source);
  for (const remote of remotes) {
    await git(runner, path, "config", `remote.${remote.name}.url`, remote.url);
    await git(
      runner,
      path,
      "config",
      `remote.${remote.name}.fetch`,
      `+refs/heads/*:refs/remotes/${remote.name}/*`,
    );
  }
  await syncDefaultRemoteHeads(runner, layer.source, path);
}

export async function layerStatus(
  runner: GitRunner,
  path: string,
): Promise<string> {
  const status = await git(runner, path, ...CLEANUP_STATUS_ARGS);
  return status;
}

/** A layer may be discarded only when the project itself contains the task tip. */
export async function layerTip(
  runner: GitRunner,
  input: TakingInput,
  layer: RecordOfLayer,
): Promise<{ head: string; onlyTask: boolean; landed: boolean }> {
  const { path } = input;
  const head = await git(runner, path, "rev-parse", "HEAD");
  const branchRef = `refs/heads/${layer.branch}`;
  const onlyTask =
    (await git(
      runner,
      path,
      "for-each-ref",
      "--format=%(refname)",
      "refs/heads",
      "refs/tags",
      "refs/stash",
    )) === branchRef &&
    (await git(runner, path, "branch", "--show-current")) === layer.branch;
  // Never drop the only copy of a commit. Verify ancestry in the original project itself.
  const projectPath = input.projectPath ?? "";
  const named = input.base?.trim() ?? "";
  const base =
    input.deleteBranch === true &&
    onlyTask &&
    input.branch === layer.branch &&
    projectPath !== ""
      ? await cleanupBaseRef(runner, projectPath, named === "" ? "HEAD" : named)
      : null;
  if (base === null) {
    return { head, onlyTask, landed: false };
  }
  const check = await runner.ask(
    ["merge-base", "--is-ancestor", head, base],
    projectPath,
    "checking the task branch",
  );
  return { head, onlyTask, landed: check.ok };
}
