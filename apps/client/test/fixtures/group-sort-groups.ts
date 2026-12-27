import { expectPresent } from "../../../../test/expect-present";
import type { ConversationSummary } from "@yuki/client-contracts";
import type { createHost } from "../../src/services/host";

// The sidebar's groups, three of them, each with its own last word: Launch said the newest
// thing, then Pricing page, then Docs. Their names sort the other way round (Docs, Launch,
// Pricing page), so an order the screen shows says which one it read.

const now = 1_700_000_000_000;

const group = (id: string, name: string, at: number): ConversationSummary => ({
  id,
  projectId: "p-site",
  kind: "group",
  name,
  archived: false,
  stewardId: null,
  participants: [],
  lastSeq: 0,
  readSeq: 0,
  unread: 0,
  preview: "",
  lastMessageAt: at,
  createdAt: now,
  updatedAt: at,
});

export function threeGroups(): ConversationSummary[] {
  return [
    group("pricing", "Pricing page", now - 60_000),
    group("docs", "Docs", now - 120_000),
    group("launch", "Launch", now),
  ];
}

export function list<T>(items: T[]) {
  return { sections: { list: items }, revisions: {}, version: 0 };
}

/**
 * `conversations.update` as the real host answers an archive, so a group leaves the list from its
 * menu.
 */
export function answerArchives(host: ReturnType<typeof createHost>) {
  host.call = (async (
    target: string,
    action: string,
    args: { conversationId: string; archived?: boolean },
  ) => {
    if (target !== "conversations" || action !== "update") {
      return {};
    }
    const current = expectPresent(
      host.conversations().find((item) => item.id === args.conversationId),
    );
    const next = { ...current, archived: args.archived ?? current.archived };
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        conversations: list(
          host
            .conversations()
            .map((item) => (item.id === current.id ? next : item)),
        ),
      },
    }));
    return { conversation: next };
  }) as typeof host.call;
}
