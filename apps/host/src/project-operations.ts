import type { ProjectGitOpsDeps } from "./project-git-context";
import type { Store } from "@yuki/host-core/store";
import type { Settings } from "./settings";
import type { LeaderMemory } from "./memory";
import type { HostSchedules } from "./schedules";
import type { AgentPlacementsHook } from "./agent-ops";
import type { Sessions } from "./sessions";

export interface ProjectOpsDeps
  extends Omit<ProjectGitOpsDeps, "projectMoved"> {
  listsMoved: () => void;
  store: Store;
  offs: (() => void)[];
  settings: Settings;
  memory: LeaderMemory;
  schedules: HostSchedules;
  deps: { now?: (() => number) | undefined; placements: AgentPlacementsHook };
  sessions: Sessions;
}
