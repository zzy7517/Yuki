import type { HostSchedules } from "../schedules";
import type { ConversationToolDeps } from "./conversation-tools";
import type { TaskMachineHost } from "./machine-host";
import type { TaskConversationHost } from "./conversation-host";
import type { Store } from "@yuki/host-core/store";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { Settings } from "../settings";
import type { PriceCatalog } from "../usage/pricing";
import type { LeaderReportBatchConfig } from "./leader-report-batcher";
import type { SwarmService } from "../swarms";

export interface TaskServices {
  schedules: HostSchedules;
  collaboration: NonNullable<ConversationToolDeps["collab"]>;
  showChat(id: string): () => void;
}

export interface TasksDeps extends TaskMachineHost, TaskConversationHost {
  sessions: TaskConversationHost["sessions"] & {
    releaseConversationOnIdle(
      conversationId: string,
      options?: { readonly defer?: boolean | undefined },
    ): Promise<void>;
  };
  store: Store;
  wire: Wire;
  settings: Settings;
  warn: (message: string) => void;
  /** False leaves the archiver's looks off, at startup and hourly; a change of the settings is then what makes it look. */
  timer?: boolean | undefined;
  /** The time the archiver reads; the machine's unless a test sets it. */
  now?: (() => number) | undefined;
  /** False, and tasks do not run: the board alone, for a test of it. */
  runs?: boolean | undefined;
  /** Shared live pricing catalog so task usage reflects refreshes and custom prices immediately. */
  pricing?: PriceCatalog | undefined;
  /** Optional coalescing/rate-limit overrides for Worker reports delivered to the global Leader. */
  leaderReportBatch?: LeaderReportBatchConfig | undefined;
  /** Optional Leader facts delta store so `get_task` advances read cursors on full reads. */
  factsDelta?:
    | { markTaskRead(conversationId: string, taskId: string): void }
    | undefined;
  /** Optional Swarm service for mounting authenticated `swarm_*` MCP tools on eligible chats. */
  swarms?: SwarmService | undefined;
}
