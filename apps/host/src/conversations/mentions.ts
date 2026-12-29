import {
  WAKE_BUDGET,
  type MessageRecord,
  type ConversationRecord,
} from "./store";
import type { ConversationState, ScheduleReply } from "./conversation-state";
import type { AgentSnapshot } from "../agents";
import { describeConversation } from "./scope";

/** What an agent's mention may do, given how many its user message has started. */
type BudgetVerdict = "wake" | "wake_last" | "capped";

/**
 * `spent` counts the mention being judged. The fifth still wakes, with a reminder alongside it;
 * after that a mention is only context, until the user speaks again and starts a new budget.
 */
export function judgeMention(spent: number): BudgetVerdict {
  if (spent > WAKE_BUDGET) {
    return "capped";
  }
  return spent === WAKE_BUDGET ? "wake_last" : "wake";
}

/**
 * The members a reply names: `@Name` at the start of one of its lines, in any case, the name whole
 * (so `@Al` is not `@Alice`). The agent itself is never woken by its own reply.
 */
export function namedIn(
  text: string,
  members: readonly { id: string; name: string }[],
  self: string,
): string[] {
  // A longer name first, so `@Alice Smith` is not read as `@Alice`.
  const byLength = members.toSorted((a, b) => b.name.length - a.name.length);
  const ids: string[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (!trimmed.startsWith("@")) {
      continue;
    }
    const rest = trimmed.slice(1);
    const found = byLength.find(
      (member) =>
        member.id !== self && member.name !== "" && names(rest, member.name),
    );
    if (found !== undefined && !ids.includes(found.id)) {
      ids.push(found.id);
    }
  }
  return ids;
}

/** Whether a text begins with a name, in any case, ending at a word boundary (space, punctuation, the end). */
function names(text: string, name: string): boolean {
  if (!text.toLowerCase().startsWith(name.toLowerCase())) {
    return false;
  }
  const after = text.charAt(name.length);
  return after === "" || !/[\p{L}\p{N}_]/u.test(after);
}
export class Mentions {
  readonly #state: ConversationState;
  readonly #schedule: ScheduleReply;

  constructor(state: ConversationState, schedule: ScheduleReply) {
    this.#state = state;
    this.#schedule = schedule;
  }

  /**
   * A reply that names other agents who took part in the chat wakes them, under the wake budget
   * of the message it descends from.
   */
  wake(
    reply: MessageRecord,
    self: AgentSnapshot,
    conversation: ConversationRecord,
  ): void {
    if (
      this.#state.deps.swarmMemberContext?.(conversation.id) !== undefined ||
      (conversation.directAgentId !== undefined &&
        conversation.directAgentId !== "") ||
      reply.status !== "done" ||
      reply.rootMessageId === null
    ) {
      return;
    }
    const root = reply.rootMessageId;
    const project = this.#state.deps.projects.get(conversation.projectId);
    const policy = describeConversation(conversation, project);
    const members =
      project !== undefined && policy.scope === "project"
        ? this.#state.access.recipients.whoWorksIn(project)
        : this.#state.deps.conversations
            .participants(conversation.id)
            .flatMap((member) => {
              const agent = this.#state.deps.agents.get(member.agentId);
              return agent === undefined
                ? []
                : [{ id: agent.id, name: agent.name }];
            });
    const named = namedIn(reply.text, members, self.id);
    if (named.length === 0) {
      return;
    }
    let verdict: BudgetVerdict = "capped";
    const woken: MessageRecord[] = [];
    this.#state.deps.store.transaction(() => {
      verdict = judgeMention(
        this.#state.deps.timeline.countWakes(conversation.id, root) + 1,
      );
      if (verdict === "capped") {
        return;
      }
      const free = named;
      if (free.length === 0) {
        return;
      }
      // Each one woken is recorded as having taken part here, as a message that names it does:
      // its turn in this chat is a turn of its own there.
      for (const id of free) {
        this.#state.deps.conversations.touch(conversation.id, id);
      }
      // Who it woke, for the next briefing ("to Alice; Alice replied").
      this.#state.deps.timeline.setMentions(reply.id, free);
      this.#state.deps.timeline.setData(reply.id, {
        ...reply.data,
        woke: free,
      });
      for (const id of free) {
        woken.push(
          this.#state.deps.timeline.append({
            conversationId: conversation.id,
            kind: "message",
            author: "agent",
            agentId: id,
            status: "queued",
            rootMessageId: root,
            replyToId: reply.id,
            data: { wokeBy: "mention" },
          }),
        );
      }
      if (verdict === "wake_last") {
        this.#state.deps.timeline.system(
          conversation.id,
          `This thread has used its ${WAKE_BUDGET} wake-ups; later mentions stay in the conversation but wake nobody until the user writes again.`,
          { event: "wake_budget", budget: WAKE_BUDGET },
        );
      }
    });
    for (const row of woken) {
      this.#schedule(conversation.id, row.agentId ?? "", row.id);
    }
    this.#state.deps.changed([conversation.id]);
  }
}
