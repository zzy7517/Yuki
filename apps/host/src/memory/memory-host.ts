import type { Store } from "@yuki/host-core/store";
import type { Conversations, Timeline } from "../conversations/store";
import type { GlobalLeaderView } from "@yuki/client-contracts";
import type { Settings } from "../settings";
import type { Projects } from "../projects";
import type { Agents } from "../agents";
import type { Sessions } from "../sessions";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import type { SshHosts } from "../ssh/hosts";
import type { HostPluginManager } from "../plugins";

export interface MemoryHost {
  store: Store;
  conversations: Pick<Conversations, "get">;
  timeline: Pick<Timeline, "get">;
  globalLeader: () => GlobalLeaderView | null;
  settings: Settings;
  projects: Pick<Projects, "get" | "list" | "requirePrimary">;
  agents: Pick<Agents, "get" | "require" | "ensureHome">;
  sessions: Pick<Sessions, "oneshot">;
  wire: Wire;
  ssh: Pick<SshHosts, "online">;
  primaryId: string;
  dataDir: string;
  plugins: HostPluginManager;
  warn: (line: string) => void;
}
