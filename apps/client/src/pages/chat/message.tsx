import type { MessageProps } from "./message/props";
import { type JSX, type ViewStyle } from "nsh";
import { createMessageModel } from "./message/model";
import { useMessageTextActions as MessageTextActions } from "./message/content";
import { MessageRow, space, radius } from "../../ui";
import { UserMessage } from "./message/user";
import { MessageTaskCard } from "./message/card";
import { MessageProposal } from "./message/proposal";
import { MessageReply } from "./message/reply";
import { MessageRunPanel } from "./message/panel";

export function Message(props: MessageProps): JSX.Element {
  const model = createMessageModel(props);
  const { item, c, card, review, reveal, operation, isActiveSearchHit } = model;
  // Count each action row inside the gap. The list already contributes 12pt.
  const spacing = (): ViewStyle => {
    if (card()) {
      return { paddingVertical: 0 };
    }
    if (review() !== undefined || item().status === "failed") {
      return { paddingVertical: space[8] };
    }
    const inset = props.phone ? 0 : space[4];
    if (item().author === "user") {
      // Reply to next bubble: 8 + 24 for actions, 12 for the list and 12 split across the rows.
      return {
        paddingTop:
          props.previousAuthor === "agent" ? space[12] - inset : inset,
        paddingBottom: 0,
      };
    }
    // Bubble to reply: the timestamp and controls take 24pt, then the list's gap.
    return {
      paddingTop: props.previousAuthor === "user" ? 0 : inset,
      paddingBottom: inset,
    };
  };
  return (
    <MessageTextActions.Provider
      value={{
        onMember: () => props.onMember,
        onOpenFile: () => props.onOpenFile,
      }}
    >
      <MessageRow
        align={item().author === "user" ? "end" : "start"}
        testID={isActiveSearchHit() ? "search-active-row" : undefined}
        onMouseEnter={reveal.onMouseEnter}
        onMouseLeave={reveal.onMouseLeave}
        onFocusIn={reveal.onFocusIn}
        onFocusOut={reveal.onFocusOut}
        style={{
          alignSelf: "stretch",
          flexDirection: "column",
          alignItems: "stretch",
          gap: item().author === "user" || card() ? space[4] : space[8],
          ...spacing(),
          ...(isActiveSearchHit()
            ? {
                backgroundColor: c().overlay,
                borderRadius: radius.md,
              }
            : {}),
        }}
      >
        <UserMessage model={model} />
        <MessageTaskCard model={model} />
        <MessageProposal model={model} />
        <If when={item().author !== "user" && !card() && !operation()}>
          <MessageReply model={model} />
        </If>
        <MessageRunPanel model={model} />
      </MessageRow>
    </MessageTextActions.Provider>
  );
}
