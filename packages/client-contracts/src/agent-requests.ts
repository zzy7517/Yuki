import type { LibraryRequest, LibraryReply } from "./library";
import type {
  AgentRuntime,
  RuntimeAdminArgs,
  AgentRuntimeInfo,
  AgentRuntimeAccount,
  RuntimeAdminResult,
} from "./agent-runtime";
import type { ThinkingLevel } from "./data";
import type { AgentView } from "./product";

export interface AgentFields {
  name: string;
  instructions?: string;
  persona?: string;
  /** What answers for the agent. */
  runtime?: AgentRuntime;
  /** `runtime:modelId`, or null to use the default. */
  model?: string | null;
  thinkingLevel?: ThinkingLevel | null;
  /** The machine to run on. Null selects the primary. */
  machineId?: string | null;
  /** Isolated account profile id on `machineId`; null uses the machine's native default directory. */
  profileId?: string | null;
  /** The plugins it has enabled. Adding one that cannot be enabled is refused. */
  plugins?: string[];
}

/**
 * Refusals of the third phase, for what is asked of a machine other than this computer
 * (`problem.code`; `params` names what):
 *
 * - `agent_other_machine` (`{ agentId, machineId }`): the agent runs on another machine than the
 *   project does. `machineId` is the machine the agent runs on, and `agentId` the agent; the
 *   project's machine is the page's to know, as the page names the project. A task works in a
 *   worktree of its project, on the project's machine, so whoever is to work in a project is to
 *   run there.
 * - `project_other_machine` (`{ projectId, machineId }`): the project is on another machine than
 *   the group's first project. `machineId` is the machine that project is on. A group's projects
 *   are all on one machine, since one of its members' sessions has one directory to start in and a
 *   task of the group makes one worktree per project on that machine.
 * - `machine_offline` (`{ machineId }`): an SSH host was asked something of (making an agent
 *   there, what it has installed, a message, a task) and it is not connected, or the remote
 *   program is not running on it.
 * - `machine_fixed` (`{ agentId, machineId }`): an agent's machine was to be changed. It is not:
 *   its directory, its chats and its sessions are on the machine it was made on. Another agent is
 *   made on the other machine instead.
 * - `unknown_runtime` (`{ runtime, machineId? }`): the runtime is not one the machine has, as
 *   the machine's own inventory says (`machineId` absent when it is this computer's). On an SSH
 *   host what may be named is what that machine has, which is not only what a client knows the
 *   names of (`AgentRuntime`): a page leaves out what it cannot draw.
 * - `unknown_session` (`{ sessionId }`): `sshHosts.stopSession` names a session the machine
 *   does not have.
 *
 * A page keeps these from being sent as far as it can: it offers the agents of the project's
 * machine alone, and offers no SSH host that is not up. The host refuses them all the same.
 */

/** Valid requests from a client. The server still validates untrusted JSON at runtime. */
export interface AgentArgs {
  library: LibraryRequest;
  resolveRuntime: Pick<
    AgentFields,
    "machineId" | "model" | "thinkingLevel" | "profileId"
  > & {
    runtime: AgentRuntime;
  };
  setDefault: { agentId: string | null };
  /**
   * Makes the agent, its workspace directory and its home project, on `machineId`'s machine.
   * Refused with `machine_offline` for an SSH host that is not up, and `unknown_runtime` for an unavailable runtime.
   */
  create: AgentFields;
  /** `avatarSeed` draws its avatar from that seed and puts it at the front of `avatarSeeds`. */
  update: { agentId: string; avatarSeed?: string } & Partial<AgentFields>;
  /** Clears it as steward, archives the chats it was alone in, and leaves its directory on disk. */
  delete: { agentId: string };
  /**
   * The external runtimes a machine has, with their models: the primary's, or `machineId`'s (which
   * has to be online to be asked). `fresh` asks the runtimes again. `runtime` asks only that
   * one, so a page can show its models while another runtime is still listing. `ids` names
   * what the machine can draw and does not list models. An SSH host is asked through the
   * remote program there (each CLI's own `--version` runs on that computer, not on this one):
   * `machine_offline` when it is not up.
   */
  runtimes: {
    fresh?: boolean;
    machineId?: string | null;
    runtime?: string;
    ids?: boolean;
  };
  /** A built-in runtime's sign-in and plan usage on the primary or `machineId` (online). */
  runtimeAccount: { runtime: string; machineId?: string; profileId?: string };
  runtimeAdmin: RuntimeAdminArgs;
  /**
   * Configures a built-in runtime override (`explicitCliPath`, `reuseLocalCli`, `autoInstall`) or
   * manages a custom `acp.<slug>` runtime on the primary or `machineId` (online).
   */
  configureRuntime: {
    machineId?: string | null;
    runtime: AgentRuntime;
    /** Reject an existing custom ACP on this machine, including at save time. */
    createOnly?: boolean;
    /** Optional display label for `acp.<slug>`. */
    label?: string | null;
    /** Explicit executable path on `machineId`; `null` clears override. */
    explicitCliPath?: string | null;
    /** Approve executing the detected local PATH binary for managed vendor CLIs (`claude`/`codex`). */
    reuseLocalCli?: boolean;
    autoInstall?: boolean;
    /** Required when creating `acp.<slug>`; `null` or `remove: true` deletes a custom ACP entry. */
    customAcpCommand?: string | null;
    customAcpArgs?: string[] | null;
    /** Delete a custom `acp.<slug>` runtime configuration (refused with `runtime_in_use` if referenced by active agents/schedules). */
    remove?: boolean;
    /** Validate path/command and run a live non-destructive model/auth probe without saving. */
    testOnly?: boolean;
  };
}
export interface AgentResults {
  library: LibraryReply;
  resolveRuntime: { agent: AgentView };
  setDefault: { agentId: string | null };
  create: { agent: AgentView };
  update: {
    agent: AgentView;
    /**
     * The level the agent had, cleared to the model's default because the model it moved to does
     * not take it. Absent when nothing was cleared.
     */
    thinkingCleared?: ThinkingLevel | undefined;
  };
  delete: { agentId: string };
  /**
   * `runtimes` is what was asked for: every runtime, or the one named by `runtime`.
   * `ids` is set only for an `ids` ask: the names, with `runtimes` empty.
   */
  runtimes: { runtimes: AgentRuntimeInfo[]; ids?: string[] };
  runtimeAccount: { account: AgentRuntimeAccount };
  runtimeAdmin: RuntimeAdminResult;
  configureRuntime: {
    runtime: AgentRuntimeInfo;
    /** A preview acknowledges support before the client can send a guarded write. */
    createOnly?: boolean;
    removed?: boolean;
  };
}
