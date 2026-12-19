/*
 * Ported from eta (`apps/eta/src/tasks/assignee.ts`), 0xfe-project/eta at the commit in VENDORED.md,
 * under the MIT license. Changed: this host has no Captain, so what refused Captain as an executor
 * is gone with it; and it reads the agents and the conversations through this host's classes.
 */
/**
 * Who a task is for, as the host knows it.
 *
 * An agent names the assignee the way the user did: by its id, or by its name. The task row keeps
 * the agent's id and nothing else, since that is what a run looks the executor up by; a name
 * stored as it was written is a task that cannot run. So the name is resolved where the task is
 * written, and a name that names nobody, or more than one agent, is refused there, with the
 * agents there are: guessing would hand the work to someone the user did not mean.
 */
import type { Agents } from "../agents";
import type { Conversations } from "../conversations/store";

interface AssigneeScope {
  /** The agents that take part in the group conversation the task is made in; undefined outside a group. */
  memberIds?: ReadonlySet<string> | undefined;
  /** The group conversation's name, for the messages of a refusal. */
  conversationName?: string | undefined;
}

/**
 * Who a task may be given to.
 *
 * A bot's chat does not limit it. The executor is any agent, named by id or by name; the machine
 * the work is on is checked where the task is made. `conversationId` is unused and kept so a
 * caller that still passes the chat does not have to change shape.
 */
export function assigneeScopeFor(
  _conversationId: string | null | undefined,
  _conversations: Pick<Conversations, "get" | "participants">,
): AssigneeScope | undefined {
  return undefined;
}

const formatAgents = (
  agents: readonly { name: string; id: string }[],
): string => agents.map((a) => `${a.name} (${a.id})`).join(", ");

/**
 * The id of the agent `assignee` names: an id first, then a name (exact, else case-insensitive)
 * among the eligible agents. Absent or blank is no assignee.
 *
 * When `scope.memberIds` is set (for a group conversation), the resolved agent must belong to that
 * group.
 */
export function resolveAssignee(
  assignee: string | undefined,
  agents: Pick<Agents, "get" | "list">,
  scope?: AssigneeScope,
): string | undefined {
  const wanted = assignee?.trim() ?? "";
  if (wanted === "") {
    return undefined;
  }

  const all = agents.list();
  const scoped = scope?.memberIds !== undefined;
  const eligible = scoped ? all.filter((a) => scope.memberIds!.has(a.id)) : all;

  const listedEligible = (): string => {
    if (eligible.length === 0) {
      return scoped
        ? `group "${scope.conversationName ?? ""}" has no eligible members`
        : "there are no agents";
    }
    return scoped
      ? `the group's eligible members are: ${formatAgents(eligible)}`
      : `the agents are: ${formatAgents(eligible)}`;
  };

  const checkScope = (agent: { id: string; name: string }): string => {
    if (scoped && !scope.memberIds!.has(agent.id)) {
      throw new Error(
        `agent "${agent.name}" (${agent.id}) is not a member of group "${scope.conversationName ?? ""}"; ${listedEligible()}`,
      );
    }
    return agent.id;
  };

  const byId = agents.get(wanted);
  if (byId !== undefined) {
    return checkScope(byId);
  }

  let named = eligible.filter((a) => a.name.trim() === wanted);
  if (named.length === 0) {
    const folded = wanted.toLowerCase();
    named = eligible.filter((a) => a.name.trim().toLowerCase() === folded);
  }
  if (named.length === 1) {
    return named[0]!.id;
  }
  if (named.length > 1) {
    throw new Error(
      `more than one agent is called "${wanted}"; name the assignee by id: ${named.map((a) => a.id).join(", ")}`,
    );
  }

  if (scoped) {
    let outside = all.filter((a) => a.name.trim() === wanted);
    if (outside.length === 0) {
      const folded = wanted.toLowerCase();
      outside = all.filter((a) => a.name.trim().toLowerCase() === folded);
    }
    if (outside.length === 1) {
      return checkScope(outside[0]!);
    }
    if (outside.length > 1) {
      throw new Error(
        `agent "${wanted}" is not a member of group "${scope.conversationName ?? ""}"; ${listedEligible()}`,
      );
    }
  }

  throw new Error(
    `no agent is "${wanted}" (assignee is an agent's name or id); ${listedEligible()}`,
  );
}
