import { serveMcpTools, type HostTool } from "@botiverse/oar/mcp";
import type { TaskDispatchTier } from "@yuki/client-contracts";
import { ARTIFACT_TOOLS_INSTRUCTIONS } from "../artifacts/tools";
import { SCHEDULE_TOOLS_INSTRUCTIONS } from "../schedules/tools";
import { SWARM_TOOLS_INSTRUCTIONS } from "../swarms";
import type { TaskToolServer } from "../sessions";
import {
  DISPATCH_INSTRUCTIONS,
  GLOBAL_LEADER_SWARM_INSTRUCTIONS,
} from "./conversation-tools";
import type { LeaderRoundBudget } from "./leader-round-budget";
import { TOOLS_SERVER } from "./tools";
import { dispatchToolsFor } from "./worker-runtime";

interface DispatchSettings {
  tiers: readonly TaskDispatchTier[];
  prompt: string;
}

interface SessionTools {
  tools: readonly HostTool[];
  extra: { tools: readonly HostTool[]; instructions?: string } | undefined;
  roundBudget: LeaderRoundBudget | undefined;
  worker: boolean;
  swarmWorker?: boolean | undefined;
  artifacts: boolean;
}

/** MCP initialization reads these instructions once. Changes to tier guidance
 * after opening are published through the live tool schema. */
function instructionsFor(
  session: SessionTools,
  names: ReadonlySet<string>,
  { tiers, prompt }: DispatchSettings,
): string {
  const parts: string[] = [];
  if (session.worker) {
    if (session.artifacts) {
      parts.push(ARTIFACT_TOOLS_INSTRUCTIONS);
    }
  } else if (session.swarmWorker === true) {
    if (session.artifacts && names.has("read_artifact")) {
      parts.push(ARTIFACT_TOOLS_INSTRUCTIONS);
    }
  } else {
    parts.push(DISPATCH_INSTRUCTIONS);
    if (names.has("manage_schedule")) {
      parts.push(SCHEDULE_TOOLS_INSTRUCTIONS);
    }
    if (names.has("enable_task_swarm")) {
      parts.push(GLOBAL_LEADER_SWARM_INSTRUCTIONS);
    }
  }
  if (names.has("swarm_add")) {
    parts.push(SWARM_TOOLS_INSTRUCTIONS);
  }
  if (tiers.length > 0 && names.has("draft_task")) {
    const guidance =
      "When the current tool schema offers tier, choose by task difficulty for automatic Worker selection.";
    parts.push(prompt ? `${guidance} Tier guidance: ${prompt}` : guidance);
  }
  if (
    session.extra?.instructions !== undefined &&
    session.extra.instructions !== ""
  ) {
    parts.push(session.extra.instructions);
  }
  return parts.join("\n\n");
}

/** A settings change refreshes only live drafting servers. Handlers and the
 * per-session Leader budget stay the same across schema changes. */
export class SessionToolServers {
  readonly #listeners = new Set<() => void>();

  constructor(
    private readonly settings: () => DispatchSettings,
    private readonly open = serveMcpTools,
  ) {}

  refresh(): void {
    for (const refresh of this.#listeners) {
      refresh();
    }
  }

  async serve(session: SessionTools): Promise<TaskToolServer> {
    const { tools, extra, roundBudget } = session;
    const names = new Set(tools.map((tool) => tool.name));
    const plugins = extra?.tools.filter((tool) => !names.has(tool.name)) ?? [];
    const toolsFor = ({ tiers, prompt }: DispatchSettings): HostTool[] => {
      const combined = [...dispatchToolsFor(tools, tiers, prompt), ...plugins];
      return roundBudget === undefined
        ? combined
        : roundBudget.wrapTools(combined);
    };

    const initial = this.settings();
    const instructions = instructionsFor(session, names, initial);
    const served = await this.open({
      name: TOOLS_SERVER,
      tools: toolsFor(initial),
      ...(instructions ? { instructions } : {}),
    });
    if (!names.has("draft_task")) {
      return served;
    }

    // A settings update during the asynchronous open predates our subscription.
    const current = this.settings();
    if (
      initial.tiers.join(",") !== current.tiers.join(",") ||
      initial.prompt !== current.prompt
    ) {
      served.setTools(toolsFor(current));
    }
    const refresh = (): void => {
      served.setTools(toolsFor(this.settings()));
    };
    this.#listeners.add(refresh);
    return {
      server: served.server,
      close: async () => {
        this.#listeners.delete(refresh);
        await served.close();
      },
    };
  }
}
