/*
 * N5 Git worktree, Blood native probe runner, and PM-131 cleanup contention helpers
 * for `blood-n4-n5-integration.test.ts`. Uses only isolated temp dirs.
 */
import type { Store } from "@yuki/host-core/store";
import { inspectWorktree, takeAwayWorktree } from "@yuki/reposcan";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { ProjectCatalog } from "../../src/project-catalog";
import {
  WorkspaceCleanup,
  type WorkspaceMachine,
} from "../../src/tasks/cleanup";
import { TaskStore } from "../../src/tasks/store";
import { gitHere } from "../../src/tasks/workspace";

export {
  inspectWorktree,
  prepareWorktree,
  takeAwayWorktree,
} from "@yuki/reposcan";

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Yuki Integration",
  GIT_AUTHOR_EMAIL: "yuki-test@example.com",
  GIT_COMMITTER_NAME: "Yuki Integration",
  GIT_COMMITTER_EMAIL: "yuki-test@example.com",
};

export const hostGit = gitHere("git");

export function runBloodProbe(bin: string, args: readonly string[]): string {
  return execFileSync(bin, [...args], { encoding: "utf8" });
}

export function initTempGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "--quiet", "-b", "main"], {
    cwd: repoDir,
    env: GIT_ENV,
  });
  writeFileSync(join(repoDir, ".gitignore"), ".env.local\n");
  writeFileSync(join(repoDir, "README.md"), "# N4/N5 Integration Repo\n");
  execFileSync("git", ["add", "."], { cwd: repoDir, env: GIT_ENV });
  execFileSync("git", ["commit", "--quiet", "-m", "initial commit"], {
    cwd: repoDir,
    env: GIT_ENV,
  });
}

export function bindProjectDirectory(store: Store, repoDir: string): string {
  store.run(
    "UPDATE directory SET path = ?, git = 1 WHERE id = 'proj-1'",
    repoDir,
  );
  const projects = new ProjectCatalog(store);
  const directoryId = projects.get("proj-1")?.directories[0]?.id;
  if (directoryId === undefined) {
    throw new Error("Expected proj-1 primary directory");
  }
  return directoryId;
}

export interface ContendedCleanupResult {
  readonly contendedOutcome: string | undefined;
  readonly lockedDuringContention: boolean;
  readonly takeCalls: number;
  readonly firstOutcome: string | undefined;
  readonly unlockedAfter: boolean;
  readonly clearedWorktree: boolean;
}

/**
 * Exercises Postmortem 131 cleanup lock contention on real `WorkspaceCleanup` backed by real
 * SQLite rows (`TaskStore` + `ProjectCatalog`) and real `@yuki/reposcan` worktree inspection/removal.
 */
export async function runContendedWorktreeCleanup(input: {
  readonly store: Store;
  readonly taskId: string;
  readonly directoryId: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly worktreesRoot: string;
  readonly nowMs: number;
}): Promise<ContendedCleanupResult> {
  const oldDoneAt = input.nowMs - 10 * 86_400_000;
  input.store.run(
    "INSERT INTO task (id, project_id, number, title, status, base_branch, created_at, updated_at) VALUES (?, 'proj-1', 3, 'Task 3', 'done', 'main', ?, ?)",
    input.taskId,
    oldDoneAt,
    oldDoneAt,
  );
  input.store.run(
    "INSERT INTO task_workspace (task_id, directory_id, position) VALUES (?, ?, 0)",
    input.taskId,
    input.directoryId,
  );
  const taskStore = new TaskStore(input.store);
  taskStore.setWorktree(
    input.taskId,
    input.directoryId,
    input.worktreePath,
    input.branch,
  );
  input.store.run(
    "UPDATE task SET updated_at = ? WHERE id = ?",
    oldDoneAt,
    input.taskId,
  );
  const projects = new ProjectCatalog(input.store);

  let takeCalls = 0;
  let clearedWorktree = false;
  const takeEntered = Promise.withResolvers<void>();
  const takeGate = Promise.withResolvers<void>();

  const machine: WorkspaceMachine = {
    id: "primary-blood-cp1",
    name: "Primary",
    online: true,
    inspect: async (inp) => inspectWorktree(hostGit, inp),
    leftovers: async () => ({ leftovers: [] }),
    take: async (inp) => {
      takeCalls += 1;
      takeEntered.resolve();
      await takeGate.promise;
      return takeAwayWorktree(hostGit, inp);
    },
    removeDead: async () => undefined,
  };

  const cleanup = new WorkspaceCleanup({
    machines: () => [machine],
    tasks: () => (clearedWorktree ? [] : taskStore.list()),
    projects: () => projects.list(),
    running: () => false,
    hasChildren: () => false,
    letGo: () => undefined,
    clearWorktree: () => {
      clearedWorktree = true;
      return true;
    },
    settings: {
      get: () => undefined,
      set: () => undefined,
    },
    store: input.store,
    localRoot: input.worktreesRoot,
    warn: () => undefined,
  });

  const key = `task:${input.taskId}:${input.directoryId}`;
  const firstRemove = cleanup.remove([key]);
  await takeEntered.promise;
  const contendedRemove = await cleanup.remove([key]);
  const lockedDuringContention = cleanup.taking(input.taskId);
  const callsWhileLocked = takeCalls;

  takeGate.resolve();
  const firstResult = await firstRemove;

  return {
    contendedOutcome: contendedRemove.rows[0]?.outcome,
    lockedDuringContention,
    takeCalls: callsWhileLocked,
    firstOutcome: firstResult.rows[0]?.outcome,
    unlockedAfter: !cleanup.taking(input.taskId),
    clearedWorktree,
  };
}
