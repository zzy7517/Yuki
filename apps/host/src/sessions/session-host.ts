import type { AgentSnapshot } from "../agents";
import type { BloodSessionStartOptions } from "./blood/drivers";
import type { SessionRecord } from "./store";
import type { ToolProviders } from "./tool-servers";
import type { SessionRuntimeHost } from "./runtime-host";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { PriceCatalog } from "../usage/pricing";
import type { ProjectSessionSettings } from "./launch";

export interface SessionTitles {
  afterTurn(record: SessionRecord, runId: string | null): Promise<void>;
  followsSession(record: SessionRecord): boolean;
  fromSession(record: SessionRecord, title: string): void;
}

export interface SessionServices extends ToolProviders {
  onUsage: (record: SessionRecord) => void;
}
export interface SessionHost extends SessionRuntimeHost {
  wire: Wire;

  warn: (message: string) => void;

  now?: () => number;

  pricing?: PriceCatalog | undefined;

  onUsage?: SessionServices["onUsage"];

  conversationTools?: SessionServices["conversationTools"];

  browserTools?: SessionServices["browserTools"];

  /** Resolve project settings once for both local and SSH sessions. */
  projectSettings?:
    | ((record: SessionRecord) => Promise<ProjectSessionSettings>)
    | undefined;

  /**
   * Optional fast synchronous predicate indicating whether `record`/`agent` is hosted by
   * the connected Blood Broker (used by recovery/reattach & fast-path short-circuiting
   * without probing adapter binaries or performing profile disk I/O).
   */
  isBloodSession?:
    | ((record: SessionRecord, agent: AgentSnapshot) => boolean)
    | undefined;

  /**
   * Optional Blood `session.engineV1` launch resolver: when connected to a Blood Broker
   * advertising `session.engineV1`, `Sessions.run()` routes turns directly through
   * compiled Blood `yuki-server` instead of legacy TS `Live` / `Fold`.
   */
  bloodLaunch?:
    | ((
        record: SessionRecord,
        agent: AgentSnapshot,
        context?: {
          readonly profileHome?: string | undefined;
          readonly restricted?: boolean | undefined;
          readonly leaderEnforcement?: "unverified" | "verified" | undefined;
        },
      ) =>
        | BloodSessionStartOptions
        | null
        | Promise<BloodSessionStartOptions | null>)
    | undefined;
}
