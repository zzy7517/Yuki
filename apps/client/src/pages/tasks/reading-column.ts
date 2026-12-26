import { computed, context } from "nsh";
import type { Layout } from "../../components/theme";
import { space } from "../../components/tokens";

export const chatWidths = [
  "compact",
  "comfortable",
  "standard",
  "wide",
] as const;
export type ChatWidth = (typeof chatWidths)[number];
export const defaultChatWidth: ChatWidth = "comfortable";

/** Widths describe the text itself, independent of side panels and the optional message index. */
const readingWidths = {
  compact: 600,
  comfortable: 720,
  standard: 960,
} as const;
const readingShare = "92%";
export const chatGutters = {
  left: space[16],
  right: space[16],
  rail: space[64],
} as const;

export function chatColumnCap(
  width: ChatWidth,
  rail: boolean,
): number | undefined {
  if (width === "wide") return undefined;
  return (
    readingWidths[width] +
    chatGutters.left +
    (rail ? chatGutters.rail : chatGutters.right)
  );
}

/** Tasks, temporary chats and subagent transcripts share the live appearance preferences. */
export const ChatColumn = context<() => { width: ChatWidth; rail: boolean }>(
  () => ({ width: defaultChatWidth, rail: false }),
);

export function useChatColumn(layout: () => Layout) {
  const column = ChatColumn();
  return computed(() => {
    const { width, rail } = column();
    const inset =
      layout() !== "phone" && (width === "compact" || width === "comfortable");
    return {
      style: {
        width: inset ? readingShare : "100%",
        maxWidth: chatColumnCap(width, rail),
        alignSelf: "center",
      },
      rail,
    } as const;
  });
}
