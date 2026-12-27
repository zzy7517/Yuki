import type { TaskWorkspaceMode } from "@yuki/client-contracts";
import type { RuntimeBindings } from "../runtime-bindings";
import type { HostRuntimesReader } from "./discovery";
import type { Agents } from "../agents";
import type { Projects } from "../projects";
import type { MachineRecord } from "../machines";
import type { MachineOf } from "../machine-work";
import type { SshHosts } from "../ssh/hosts";
import type { LocalDaemon } from "../local-daemon";
import type { TaskBrowsersDeps } from "./browser";

export interface TaskMachineHost {
  bindings: RuntimeBindings;
  hostRuntimes: HostRuntimesReader;
  agents: Agents;
  projects: Pick<
    Projects,
    | "get"
    | "require"
    | "list"
    | "directory"
    | "legacyDirectories"
    | "resolveGitWorkspaces"
    | "touchMachineUsed"
    | "checkoutsOnMachine"
  >;
  /** The git program the board asks whether a directory is in a work tree. */
  git?: string | undefined;
  /** Whether a directory is inside a git work tree; the machine's git is asked unless a test answers. */
  isRepository?: ((path: string) => Promise<boolean>) | undefined;
  runtimeLabel(id: string, machineId?: string | null): string;
  /** This machine, the primary: where a run of a project on it works. */
  primary: MachineRecord;
  /**
   * The machine a run works on, whoever it is: this one, or an SSH host (`machine-work.ts`). A
   * run asks it where its worktrees are made and what git says of them, and no caller decides
   * which kind of machine it has.
   */
  machineOf: MachineOf;
  /**
   * The SSH hosts, whose projects tasks work in too: asked whether a project's host is linked,
   * and how the machine a run works on stands. Left out, a task works on this machine alone.
   */
  ssh?:
    | Pick<
        SshHosts,
        | "byMachine"
        | "machineView"
        | "requireRuntimes"
        | "standing"
        | "onChange"
        | "onStopSession"
        | "worktree"
        | "noteMachine"
        | "probe"
        | "list"
        | "terminal"
        | "program"
        | "watch"
      >
    | undefined;
  /** Optional local SessionBroker client for primary-machine recovery notifications. */
  localDaemon?: Pick<LocalDaemon, "standing" | "onChange"> | undefined;
  /** The host's data directory. */
  dataDir: string;
  /** Where the worktrees and their dependency clones go: `<data dir>/worktrees` unless told otherwise. */
  worktreesDir: string;
  /** Optional embedded browser engine/guardrail overrides (for tests and custom launches). */
  browsers?:
    | Pick<
        TaskBrowsersDeps,
        "limits" | "managedLaunch" | "platform" | "arch" | "createLocalEngine"
      >
    | undefined;
}

export type WorkspaceFor = (
  projectId: string,
  directoryIds: readonly string[],
) => Promise<TaskWorkspaceMode>;
