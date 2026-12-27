import type { InboxItemView } from "@yuki/client-contracts";
import { uiText } from "../../i18n";

const LINE = {
  question: "inboxLineQuestion",
  draft: "inboxLineDraft",
  review: "inboxLineReview",
  blocked: "inboxLineBlocked",
  failed: "inboxLineFailed",
  created: "inboxLineCreated",
  schedule: "inboxLineSchedule",
} as const;

/** The kinds that wait for the person, and so say which chat the task is in when nobody's action is named. */
const WAITS = new Set<InboxItemView["kind"]>(["review", "blocked"]);

/**
 * The row's second line: who did what, or the brand line when a snooze has come back unread.
 *
 * An agent's action names the agent (`inboxLineBy`). A row that is not an agent's own (the
 * system's change, a draft, a host from before it said whose) says what it is, and a task that
 * waits for the person adds the chat it is in, as the row did before. A comment is its own words.
 */
export function inboxSecondLine(
  item: InboxItemView,
  actorName: string,
  conversationName = "",
): { text: string; woke: boolean } {
  if (item.woke === "due" && item.unread) {
    return {
      text: uiText("inboxSnoozeReturned", { count: item.held }),
      woke: true,
    };
  }
  const action =
    item.kind === "comment"
      ? item.detail.trim() || uiText("inboxKindComment")
      : item.kind === "schedule"
        ? item.detail.trim() ||
          uiText(
            item.status === "failed"
              ? "inboxLineScheduleFailed"
              : "inboxLineSchedule",
          )
        : uiText(LINE[item.kind]);
  const who = actorName.trim();
  if (who !== "") {
    return {
      text: uiText("inboxLineBy", { name: who, action }),
      woke: false,
    };
  }
  const chat = WAITS.has(item.kind) ? conversationName.trim() : "";
  return {
    text: chat === "" ? action : uiText("inboxLineIn", { action, name: chat }),
    woke: false,
  };
}
