import type { TasksDeps } from "./dependencies";
import type { WorkspaceMachine } from "./cleanup";
import { gitHere } from "./workspace";
import { GIT } from "./task-placement";
import {
  inspectWorktree,
  worktreeInventory,
  takeAwayWorktree,
  removeDeadWorktree,
  unmountLayer,
} from "@yuki/reposcan";

/**
 * The machines the worktrees are on, as the cleanup asks of them: this one, whose git is asked
 * here in a child process, and every SSH host, whose git its remote program asks by the same
 * rules (`apps/remote`). A host that is not linked says so, and nothing is asked of it.
 */
export function workspaceMachines(deps: TasksDeps): WorkspaceMachine[] {
  const git = gitHere(deps.git ?? GIT);
  const root = deps.worktreesDir;
  const out: WorkspaceMachine[] = [
    {
      id: deps.primary.id,
      name: deps.primary.name,
      online: true,
      inspect: async (input) => {
        const facts = await inspectWorktree(git, {
          path: input.path,
          ...(input.projectPath === undefined
            ? {}
            : { projectPath: input.projectPath }),
          ...(input.base === undefined ? {} : { base: input.base }),
        });
        return facts;
      },
      leftovers: worktreeInventory.bind(undefined, root),
      take: async (input) => {
        const result = await takeAwayWorktree(git, {
          path: input.path,
          ...(input.projectPath === undefined
            ? {}
            : { projectPath: input.projectPath }),
          ...(input.branch === undefined ? {} : { branch: input.branch }),
          ...(input.base === undefined ? {} : { base: input.base }),
          ...(input.discardChanges === true ? { discardChanges: true } : {}),
          ...(input.deleteBranch === true ? { deleteBranch: true } : {}),
        });
        return result;
      },
      // Asked of git again here, as the remote program asks on its own machine: nothing git can
      // speak of goes as plain files, whatever a moment ago said of it.
      removeDead: async (path) => {
        const read = await inspectWorktree(git, { path });
        if (read.state !== "unreadable") {
          throw new Error(
            read.state === "missing"
              ? "there is no such directory"
              : "git reads this worktree: it is not removed as plain files",
          );
        }
        await removeDeadWorktree(root, path);
      },
      unmountLayer: async (path) => {
        const result = await unmountLayer(path, root);
        return result;
      },
    },
  ];
  const ssh = deps.ssh;
  if (ssh === undefined) {
    return out;
  }
  for (const record of ssh.list()) {
    const view = ssh.machineView(record);
    const id = view.id;
    out.push({
      id,
      name: view.name,
      online: view.status === "online",
      inspect: async (input) => {
        const facts = await ssh.worktree(id, "worktree.inspect", {
          path: input.path,
          ...(input.projectPath === undefined
            ? {}
            : { projectPath: input.projectPath }),
          ...(input.base === undefined ? {} : { base: input.base }),
        });
        return facts;
      },
      leftovers: async (claimed) => {
        const inventory = await ssh.worktree(id, "worktree.leftovers", {
          claimed: [...claimed],
        });
        return inventory;
      },
      take: async (input) => {
        const answer = await ssh.worktree(id, "worktree.remove", {
          path: input.path,
          ...(input.projectPath === undefined
            ? {}
            : { projectPath: input.projectPath }),
          ...(input.branch === undefined ? {} : { branch: input.branch }),
          ...(input.base === undefined ? {} : { base: input.base }),
          ...(input.discardChanges === true ? { discardChanges: true } : {}),
          ...(input.deleteBranch === true ? { deleteBranch: true } : {}),
        });
        // The program's words are the rule's own (`WorktreeTaking`): kept for work not committed,
        // gone, or not there. A worktree it kept is the one way of `kept`.
        const result: unknown = answer.result;
        if (result === "kept") {
          return { result: "kept", why: "uncommitted" };
        }
        if (result === "absent") {
          return { result: "absent" };
        }
        if (result !== "removed") {
          throw new Error(`${view.name} did not take ${input.path} away`);
        }
        return {
          result: "removed",
          branch:
            answer.branch === "deleted" || answer.branch === "kept"
              ? answer.branch
              : "none",
        };
      },
      removeDead: async (path) => {
        await ssh.worktree(id, "worktree.removeDead", { path });
      },
      unmountLayer: async (path) => {
        const program = ssh.program(id);
        if (
          program &&
          !program.hello.capabilities.includes("worktree.unmountLayer")
        ) {
          return { outcome: "skipped", reason: "upgrade" };
        }
        const result = await ssh.worktree(id, "worktree.unmountLayer", {
          path,
        });
        return result;
      },
    });
  }
  return out;
}
