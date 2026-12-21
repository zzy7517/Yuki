import { WireError } from "@yuki/client-contracts/wire";
import { localizedText, uiText } from "../i18n";
import type { RefusalNames } from "./machine-refusal";

/**
 * One of the refusals of the Leader version (`docs/project-leader.md` §3.3), for what was asked
 * of a chat or a project: what the host named, by id, each possibly left out.
 */
export type LeaderRefusal =
  | { code: "leader_required"; projectId?: string }
  | { code: "agent_busy"; agentIds: string[]; conversationId?: string }
  | { code: "unknown_mention"; agentId?: string }
  | { code: "project_has_no_directory"; projectId?: string }
  | { code: "leader_is_project_wide" }
  | { code: "leader_busy" | "leader_changed" }
  | { code: "global_leader_chat"; conversationId?: string }
  | { code: "not_a_free_chat"; conversationId?: string }
  | { code: "agent_in_use" }
  | { code: "agent_is_leader"; projects: string[] }
  | { code: "shared_context" }
  | { code: "shared_context_confirm"; conversations: string[] }
  /** First setup could not seat a Leader: the agent it passed over, when there was one. */
  | { code: "global_leader_required"; agentId?: string };

/** A host's parameter that is a list of ids, comma-joined. */
const joined = (params: Record<string, unknown>, key: string): string[] => {
  const value = params[key];
  return typeof value === "string"
    ? value
        .split(",")
        .map((one) => one.trim())
        .filter(Boolean)
    : [];
};
const named = (params: Record<string, unknown>, key: string) => {
  const value = params[key];
  return typeof value === "string" && value !== "" ? value : undefined;
};

/** The code a host gave its refusal, when the failure is one; undefined for any other failure. */
export function refusalCode(problem: unknown): string | undefined {
  return problem instanceof WireError ? problem.problem?.code : undefined;
}

/** The Leader version's refusal a failure is, or undefined for any other failure. */
export function leaderRefusal(problem: unknown): LeaderRefusal | undefined {
  const refused = problem instanceof WireError ? problem.problem : undefined;
  const params = refused?.params ?? {};
  switch (refused?.code) {
    case "leader_required":
      return {
        code: "leader_required",
        projectId: named(params, "projectId"),
      };
    case "agent_busy":
      return {
        code: "agent_busy",
        agentIds: joined(params, "busy"),
        conversationId: named(params, "conversationId"),
      };
    case "unknown_mention":
      return { code: "unknown_mention", agentId: named(params, "agentId") };
    case "project_has_no_directory":
      return {
        code: "project_has_no_directory",
        projectId: named(params, "projectId"),
      };
    case "leader_is_project_wide":
      return { code: "leader_is_project_wide" };
    case "leader_busy":
      return { code: "leader_busy" };
    case "leader_changed":
      return { code: "leader_changed" };
    case "global_leader_chat":
      return {
        code: "global_leader_chat",
        conversationId: named(params, "conversationId"),
      };
    case "not_a_free_chat":
      return {
        code: "not_a_free_chat",
        conversationId: named(params, "conversationId"),
      };
    case "agent_in_use":
      return { code: "agent_in_use" };
    case "agent_is_leader":
      return { code: "agent_is_leader", projects: joined(params, "projects") };
    case "shared_context":
      return { code: "shared_context" };
    case "shared_context_confirm":
      return {
        code: "shared_context_confirm",
        conversations: joined(params, "conversations"),
      };
    case "global_leader_required":
      return {
        code: "global_leader_required",
        agentId: named(params, "agentId"),
      };
    default:
      return undefined;
  }
}

/** The agents a refusal for busy agents names: `busy` when it says them, else the one it names. */
export function busyAgents(problem: unknown): string[] {
  const refused = leaderRefusal(problem);
  if (refused?.code !== "agent_busy") return [];
  if (refused.agentIds.length) return refused.agentIds;
  const params =
    (problem instanceof WireError ? problem.problem?.params : undefined) ?? {};
  return typeof params.agentId === "string" ? [params.agentId] : [];
}

/**
 * The line that says agents are at work in another topic of the project (`agent_busy`): one
 * agent in the singular, each by the name the lists have, or by its id where the client has none.
 */
export function busyTitle(problem: unknown, names: RefusalNames = {}): string {
  const list = busyAgents(problem).map((id) => names.agent?.(id)?.name ?? id);
  const who = list.length ? list.join(", ") : uiText("agent");
  return uiText(list.length === 1 ? "agentBusyOneTitle" : "agentBusyTitle", {
    names: who,
  });
}

/**
 * The sentence for one of these refusals, in the user's words and with the names the client's
 * lists have; undefined for any other failure. `leader_required`, `agent_busy` and
 * `shared_context_confirm` are also places the page takes the person (the Leader picker, the
 * other topic, a confirmation), which their callers do themselves with `leaderRefusal`; this is
 * what the failure is called wherever it is only said.
 */
export function leaderRefusalText(
  problem: unknown,
  names: RefusalNames = {},
): string | undefined {
  const refused = leaderRefusal(problem);
  if (!refused) return undefined;
  switch (refused.code) {
    case "leader_required":
      return uiText("leaderRequiredTitle");
    case "agent_busy":
      return busyTitle(problem, names);
    case "unknown_mention":
      return uiText("unknownMention");
    case "project_has_no_directory":
      return uiText("noFolderTitle");
    case "leader_is_project_wide":
      return uiText("leaderProjectWide");
    case "leader_busy":
      return uiText("leaderSwitchBusy");
    case "leader_changed":
      return uiText("leaderSwitchChanged");
    case "global_leader_chat":
      return uiText("globalLeaderChatRefused");
    case "not_a_free_chat":
      return uiText("notAFreeChat");
    case "agent_in_use":
      return localizedText(
        "This agent is still in use. Its settings and history are unchanged.",
        "智能体仍在使用中，设置和历史记录已保留。",
      );
    case "agent_is_leader": {
      const projects = refused.projects.map((id) => names.project?.(id) ?? id);
      return uiText("agentIsLeader", {
        projects:
          projects.join(", ") || localizedText("its projects", "它的项目"),
      });
    }
    case "shared_context":
      return uiText("sharedContextEdit");
    case "shared_context_confirm":
      return uiText("resetProjectTitle", {
        name: uiText("agent"),
      });
    case "global_leader_required":
      return uiText("globalLeaderChoose");
  }
}
