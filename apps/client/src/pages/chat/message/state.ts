import {
  type MessageView,
  type CaptainOperationView,
  captainProposalOf,
} from "@yuki/client-contracts";
import type { MessageProps } from "./props";
import { useHost } from "../../../services/host";
import { colors } from "../../../ui";
import { createReveal } from "../reveal";
import { reviewItemsOf } from "../captain-review";
import { activeReply } from "../member-status";
import { messageTime } from "../message-time";
import { TimelineSearchHighlight as useTimelineSearchHighlight } from "../timeline-search";

/** Historical Captain `dispatch_task` rows stored as `kind: "message"` before `task_card` emission. */
function isCaptainDispatchMessage(message: MessageView): boolean {
  return (
    message.kind === "message" &&
    message.author === "captain" &&
    typeof message.data.taskId === "string" &&
    typeof message.data.captainAssignmentId === "string"
  );
}
export interface MessageState {
  props: MessageProps;
  host: ReturnType<typeof useHost>;
  c: ReturnType<typeof colors>;
  item: () => MessageView;
  active: () => boolean;
  isActiveSearchHit: () => boolean;
  reveal: ReturnType<typeof createReveal>;
  actionsShown: () => boolean;
  review: () => ReturnType<typeof reviewItemsOf> | undefined;
  stamp: () => string;
  isTaskCard: () => boolean;
  card: () => boolean;
  operation: () => CaptainOperationView | undefined;
  memberSession: () => string | null | undefined;
}
export function createMessageState(props: MessageProps): MessageState {
  const host = useHost();
  const c = colors();
  const item = (): MessageView => props.item;
  const review: MessageState["review"] = () => {
    const items = reviewItemsOf(item());
    return items.length > 0 ? items : undefined;
  };
  const active = (): boolean => activeReply(item().status);
  /** The row's actions (insert, copy) show on hover, on focus inside, and always where
   * the pointer cannot hover or the layout is narrow (reveal.ts). */
  const reveal = createReveal({ narrow: () => props.phone });
  const actionsShown = (): boolean =>
    reveal.shown() || props.inserting === true;
  /** The member's session, at work or not: the run panel reads the reply's run from it. */
  const memberSession = (): string | null | undefined =>
    props.members.find((member) => member.agentId === item().agentId)
      ?.sessionId;
  const stamp = (): string =>
    messageTime(props.taskStartedAt ?? item().createdAt, props.phone);
  const operation = (): CaptainOperationView | undefined => {
    const proposal = captainProposalOf(item());
    return proposal
      ? host
          .list<CaptainOperationView>("captain", "operations")
          .find((op) => op.id === proposal.operationId)
      : undefined;
  };
  const isTaskCard = (): boolean =>
    item().kind === "task_card" || isCaptainDispatchMessage(item());
  const card = (): boolean => isTaskCard() || item().kind === "task_draft";
  const searchHighlight = useTimelineSearchHighlight();
  const isActiveSearchHit = (): boolean =>
    Boolean(searchHighlight.query()) &&
    searchHighlight.activeMessageId() === item().id;
  return {
    props,
    host,
    c,
    item,
    isActiveSearchHit,
    active,
    reveal,
    actionsShown,
    review,
    stamp,
    isTaskCard,
    card,
    operation,
    memberSession,
  };
}
