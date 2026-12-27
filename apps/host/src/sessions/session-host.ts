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

  computerTools?: SessionServices["computerTools"];

  /** Resolve project settings once for both local and SSH sessions. */
  projectSettings?:
    | ((record: SessionRecord) => Promise<ProjectSessionSettings>)
    | undefined;
}
