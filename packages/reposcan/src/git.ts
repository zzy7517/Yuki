/*
 * Git's environment, the one every git of the two programs is run in: the host's for a project's
 * worktree (`apps/host/src/tasks/workspace.ts`), for a question about a directory and for a new
 * repository (`apps/host/src/git.ts`), and the remote program's for the same worktree and for
 * what the host asks of its git (`apps/remote/src/daemon/services.ts`). In the environment it
 * starts with there may be a variable naming another repository (`GIT_DIR`, `GIT_WORK_TREE`: the
 * host is a coding tool's process, and a machine's login shell may export one), and a prompt of
 * any kind would wait on a person who is not there.
 *
 * The rules are orca's (stablyai/orca, MIT, at the commit in `scripts/vendor/ORCA_COMMIT`; its
 * notice is kept whole in `scripts/vendor/orca-LICENSE`): its `nonInteractiveGitEnv` and its
 * `untranslatedGitOutputEnv`, which the host's `git.ts` ran and the remote program's `services.ts`
 * ran again, a copy each, before both asked here.
 */

import type { GitRunner } from "./worktree-types";

/** Git reports missing identity differently with useConfigOnly and with an explicitly
 * empty name. A hook mentioning a config key can be refusing an unrelated change. */
const MISSING_IDENTITY = [
  /(?:author|committer) identity unknown/iu,
  /please tell me who you are/iu,
  /unable to auto-detect email address/iu,
  /no (?:email|name) was given and auto-detection is disabled/iu,
  /empty ident name|name consists only of disallowed characters/iu,
];

export function isMissingGitIdentity(message: string): boolean {
  return MISSING_IDENTITY.some((pattern) => pattern.test(message));
}

/** What an environment says that is not for git: another repository, or a language. */
const NOT_FOR_GIT =
  /^(?:GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_NAMESPACE|GIT_PREFIX|LANGUAGE|LANG|LC_.*)$/u;

// Cleanup must see untracked work even when the user hides it from interactive status.
export const CLEANUP_STATUS_ARGS = [
  "status",
  "--porcelain",
  "--untracked-files=normal",
] as const;

/** A tag can shadow a branch, or survive its deletion. Require an explicit tag for cleanup. */
export async function cleanupBaseRef(
  runner: GitRunner,
  cwd: string,
  base: string,
): Promise<string | null> {
  if (base.startsWith("-")) {
    return null;
  }
  if (
    base === "HEAD" ||
    base.startsWith("refs/") ||
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/iu.test(base)
  ) {
    return base;
  }
  const answer = await runner.ask(
    [
      "-c",
      "core.warnAmbiguousRefs=true",
      "rev-parse",
      "--verify",
      "--quiet",
      "--symbolic-full-name",
      "--end-of-options",
      base,
    ],
    cwd,
    "checking the worktree base for an unambiguous branch",
  );
  const ref = answer.ok ? answer.stdout.trim() : "";
  return ref.startsWith("refs/heads/") || ref.startsWith("refs/remotes/")
    ? ref
    : null;
}

/** Non-interactive git overrides shared by worktree and host git commands. */
export const NON_INTERACTIVE_GIT_ENV = {
  LC_ALL: "C",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
  GIT_OPTIONAL_LOCKS: "0",
} as const;

/**
 * The environment git is run in, made of `of` (a process's): without the above, its words in
 * English (`C`, which every machine has) so what it says can be read, and no prompt of any kind:
 * nothing here reaches a remote or a credential helper.
 */
export function gitEnv(of: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(of)) {
    if (!NOT_FOR_GIT.test(name)) env[name] = value;
  }
  return {
    ...env,
    ...NON_INTERACTIVE_GIT_ENV,
  };
}
