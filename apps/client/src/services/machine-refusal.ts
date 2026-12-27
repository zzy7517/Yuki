import { WireError } from "@yuki/client-transport";
import { localizedText, uiText } from "../i18n";

/**
 * One of the third phase's refusals (`product.ts`), for what is asked of a machine other than
 * this computer: what the host named, by id, each possibly left out.
 */
type MachineRefusal =
  | { code: "agent_other_machine"; agentId?: string; machineId?: string }
  | { code: "project_other_machine"; projectId?: string; machineId?: string }
  | { code: "machine_offline"; machineId?: string }
  | { code: "runtime_not_on_machine"; runtime?: string; machineId?: string }
  | { code: "machine_fixed"; agentId?: string; machineId?: string }
  | { code: "unknown_runtime"; runtime?: string; machineId?: string }
  | { code: "unknown_session"; sessionId?: string };

/** The refusal a failure is, or undefined for any other failure. */
export function machineRefusal(problem: unknown): MachineRefusal | undefined {
  const refused = problem instanceof WireError ? problem.problem : undefined;
  const params = refused?.params ?? {};
  const named = (key: string): string | undefined => {
    const value = params[key];
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  switch (refused?.code) {
    case "agent_other_machine":
      return {
        code: "agent_other_machine",
        agentId: named("agentId"),
        machineId: named("machineId"),
      };
    case "project_other_machine":
      return {
        code: "project_other_machine",
        projectId: named("projectId"),
        machineId: named("machineId"),
      };
    case "machine_offline":
      return { code: "machine_offline", machineId: named("machineId") };
    case "runtime_not_on_machine":
      return {
        code: "runtime_not_on_machine",
        runtime: named("runtime"),
        machineId: named("machineId"),
      };
    case "machine_fixed":
      return {
        code: "machine_fixed",
        agentId: named("agentId"),
        machineId: named("machineId"),
      };
    case "unknown_runtime":
      return {
        code: "unknown_runtime",
        runtime: named("runtime"),
        machineId: named("machineId"),
      };
    case "unknown_session":
      return { code: "unknown_session", sessionId: named("sessionId") };
    default:
      return undefined;
  }
}

/** An agent as its refusal needs it: its name, and the machine it is on. */
interface RefusalAgent {
  name: string;
  /** As the third phase counts it: this computer for an agent that says nothing. */
  machineId: string | undefined;
}

/**
 * Where a refusal finds the names it is said with: the client's own lists. Each gives what it
 * knows of an id, or nothing; a name not found is said generically.
 */
export interface RefusalNames {
  agent?: (id: string) => RefusalAgent | undefined;
  machine?: (id: string) => string | undefined;
  project?: (id: string) => string | undefined;
  /** A chat's name, for a refusal that takes the person to another topic (the Leader version). */
  conversation?: (id: string) => string | undefined;
}

/** What the known runtimes are called, for one the machine has not named itself. */
const runtimeLabels: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  pi: "Pi",
  antigravity: "Antigravity",
  grok: "Grok Build",
  qwen: "Qwen Code",
  cursor: "Cursor CLI",
  vibe: "Mistral Vibe",
  bottega: "Bottega",
  codebuddy: "CodeBuddy Code",
  devin: "Devin",
  dsh: "DeepSeek Harness",
  factory: "Factory Droid",
  kimi: "Kimi Code",
  muse: "Muse Code",
  qoder: "Qoder",
};

/** A runtime's name: the CLI's brand where known. */
export function runtimeName(id: string): string {
  return runtimeLabels[id] ?? id;
}

/**
 * The sentence for one of the third phase's refusals, in the user's words and with the names the
 * client's lists have (an agent, a machine); undefined for any other failure. The host's own
 * sentence for these is a diagnostic, as for every coded refusal.
 */
export function machineRefusalText(
  problem: unknown,
  names: RefusalNames = {},
): string | undefined {
  const refused = machineRefusal(problem);
  if (!refused) {
    return undefined;
  }
  switch (refused.code) {
    case "agent_other_machine": {
      const agent =
        refused.agentId !== undefined && refused.agentId !== ""
          ? names.agent?.(refused.agentId)
          : undefined;
      // Where the agent runs, as the client knows it (the agent's own machine); the host's
      // `machineId` says which machine it speaks of when the agent is not in the list.
      const machineId = agent?.machineId ?? refused.machineId;
      const machine =
        machineId !== undefined && machineId !== ""
          ? names.machine?.(machineId)
          : undefined;
      if (agent && machine !== undefined && machine !== "") {
        return uiText("refusalAgentOnMachine", {
          agent: agent.name,
          machine,
        });
      }
      if (agent) {
        return uiText("refusalAgentElsewhere", { agent: agent.name });
      }
      return uiText("refusalAgentUnknown");
    }
    case "project_other_machine": {
      // The first project of the group is the page's to know: it names it where the group is made.
      const project =
        refused.projectId !== undefined && refused.projectId !== ""
          ? names.project?.(refused.projectId)
          : undefined;
      return project !== undefined && project !== ""
        ? uiText("refusalProjectOnAnotherMachine", { project })
        : uiText("refusalProjectElsewhere");
    }
    case "machine_offline": {
      const machine =
        refused.machineId !== undefined && refused.machineId !== ""
          ? names.machine?.(refused.machineId)
          : undefined;
      return machine !== undefined && machine !== ""
        ? uiText("refusalMachineOffline", { machine })
        : uiText("refusalMachineOfflineUnknown");
    }
    case "runtime_not_on_machine": {
      const runtime =
        refused.runtime !== undefined && refused.runtime !== ""
          ? runtimeName(refused.runtime)
          : uiText("runtime");
      const machine =
        refused.machineId !== undefined && refused.machineId !== ""
          ? names.machine?.(refused.machineId)
          : undefined;
      return machine !== undefined && machine !== ""
        ? uiText("refusalRuntimeNotOnMachine", { runtime, machine })
        : uiText("refusalRuntimeNotOnMachineUnknown", { runtime });
    }
    case "machine_fixed": {
      // The machine named is the agent's own, where all of it stays.
      const agent =
        refused.agentId !== undefined && refused.agentId !== ""
          ? names.agent?.(refused.agentId)
          : undefined;
      const machine =
        refused.machineId !== undefined && refused.machineId !== ""
          ? names.machine?.(refused.machineId)
          : undefined;
      if (agent && machine !== undefined && machine !== "") {
        return uiText("refusalMachineFixed", {
          agent: agent.name,
          machine,
        });
      }
      if (agent) {
        return uiText("refusalMachineFixedNoMachine", { agent: agent.name });
      }
      return uiText("refusalMachineFixedUnknown");
    }
    case "unknown_runtime": {
      const runtime =
        refused.runtime !== undefined && refused.runtime !== ""
          ? runtimeName(refused.runtime)
          : localizedText("that runtime", "这个运行方式");
      // No machine named is this computer.
      if (refused.machineId === undefined) {
        return uiText("refusalRuntimeUnknownHere", { runtime });
      }
      const machine = names.machine?.(refused.machineId);
      return machine !== undefined && machine !== ""
        ? uiText("refusalRuntimeUnknown", { runtime, machine })
        : uiText("refusalRuntimeUnknownNoMachine", { runtime });
    }
    case "unknown_session":
      return uiText("refusalSessionUnknown");
  }
}
