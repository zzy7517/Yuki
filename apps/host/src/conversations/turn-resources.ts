import type { ProjectRecord, Projects } from "../projects";
import type { ProjectWorkspace } from "@yuki/reposcan";
import type { Agents } from "../agents";
import type { Sessions } from "../sessions";
import type { Attachments } from "../attachments";
import type { Artifacts } from "../artifacts";
import type { LeaderFactsDigest } from "../tasks/leader-facts-delta";
import type { SharedReports } from "../tasks/shared-reports";

export interface SwarmTurnLocation {
  readonly cwd: string;
  readonly additionalDirectories: readonly string[];
  readonly note: string;
}

export interface SwarmMemberContext {
  readonly role: "coordinator" | "worker";
  readonly memberName: string;
  readonly swarmId: string;
  readonly swarmTitle: string;
}

export interface TurnResources {
  memoryNote?: (
    conversationId: string,
    agentId: string,
    messageId?: string,
    options?: { fresh?: boolean },
  ) => Promise<string>;
  projectWorkspace(
    project: ProjectRecord,
    machineId?: string,
  ): Promise<ProjectWorkspace>;
  agents: Agents;
  projects: Projects;
  sessions: Sessions;
  /** The files a message carries: what it claims, and what its readers are told of them. */
  attachments: Attachments;
  /** Persistent artifacts store for expanding `@artifact` citations into turn briefings. */
  artifacts?: Artifacts | undefined;
  /** Push cited binary/image artifacts to an SSH remote machine's cache directory. */
  pushArtifactToRemote?:
    | ((
        machineId: string,
        cacheFilename: string,
        bytes: Buffer,
      ) => Promise<string | undefined>)
    | undefined;
  /**
   * The machines: this one, and how an SSH one stands. A message for a conversation on an SSH
   * host wakes agents there, so it is refused (`machine_offline`) while the host is not linked,
   * before it is written.
   */
  machines?:
    | {
        primaryId: string;
        online(machineId: string): boolean;
        standing?(machineId: string): "online" | "trying" | "down";
        daemonHosted?(machineId: string | null): boolean;
      }
    | undefined;
  /**
   * The global Leader's free chat, if one is bound (`ADR-0004`, `ADR-0005`): used to tell the
   * agent in that door that it coordinates across projects rather than editing repos directly.
   */
  globalLeader?:
    | (() => { conversationId: string; agentId: string } | null)
    | undefined;
  /** User-configured global Leader standing instructions (`leader.instructions`), injected statically via `appendSystemPrompt`. */
  leaderInstructions?: (() => string) | undefined;
  /**
   * Bounded incremental task facts delta (`tasks/leader-facts-delta.ts`) injected at the start of
   * a Leader's user-triggered turn, with cursor advancement deferred until the runtime starts the
   * turn (`commit()`).
   */
  factsDelta?:
    | ((who: {
        agentId: string;
        conversationId: string;
        projectId: string | null;
        upToSeq: number;
      }) => LeaderFactsDigest | undefined)
    | undefined;
  /**
   * The recent task reports a project shares with its agents (`tasks/shared-reports.ts`): what a
   * turn of an agent of the project is told, as reference, in front of its words.
   */
  reports?: Pick<SharedReports, "for" | "told"> | undefined;
  /** Working directory override for a Swarm member conversation (e.g. `share` or `branch` copy). */
  swarmLocation?:
    | ((conversationId: string) => SwarmTurnLocation | undefined)
    | undefined;
  /** Role and identity metadata when a conversation belongs to an active Swarm. */
  swarmMemberContext?:
    | ((conversationId: string) => SwarmMemberContext | undefined)
    | undefined;
}
