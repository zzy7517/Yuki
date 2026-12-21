/*
 * Ported from eta (`apps/eta/src/tasks/assignee.ts`), 0xfe-project/eta at the commit in `scripts/vendor/ETA_COMMIT`,
 * under the MIT license. Changed: this host has no Captain, so what refused Captain as an executor
 * is gone with it, and so is the group a task was proposed in limiting who may take it; and it
 * reads the agents through this host's class.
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

const formatAgents = (
  agents: readonly { name: string; id: string }[],
): string => agents.map((a) => `${a.name} (${a.id})`).join(", ");

/**
 * The id of the agent `assignee` names: an id first, then a name (exact, else case-insensitive).
 * Absent or blank is no assignee.
 *
 * Who a task may be given to is not limited by the chat it is proposed in: the executor is any
 * agent, and the machine the work is on is checked where the task is made.
 */
export function resolveAssignee(
  assignee: string | undefined,
  agents: Pick<Agents, "get" | "list">,
): string | undefined {
  const wanted = assignee?.trim() ?? "";
  if (wanted === "") return undefined;

  const all = agents.list();
  const listed = (): string =>
    all.length === 0
      ? "there are no agents"
      : `the agents are: ${formatAgents(all)}`;

  const byId = agents.get(wanted);
  if (byId !== undefined) return byId.id;

  let named = all.filter((a) => a.name.trim() === wanted);
  if (named.length === 0) {
    const folded = wanted.toLowerCase();
    named = all.filter((a) => a.name.trim().toLowerCase() === folded);
  }
  if (named.length === 1) return named[0]!.id;
  if (named.length > 1)
    throw new Error(
      `more than one agent is called "${wanted}"; name the assignee by id: ${named.map((a) => a.id).join(", ")}`,
    );

  throw new Error(
    `no agent is "${wanted}" (assignee is an agent's name or id); ${listed()}`,
  );
}
