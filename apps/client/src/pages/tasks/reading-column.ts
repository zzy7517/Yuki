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
export const chatGutter = space[16];

// Reserve space on both sides so the column remains centred. The ticks sit
// against the pane edge and leave the text and input aligned at every width.
function railInset(width: ChatWidth) {
  return width === "comfortable" || width === "compact" ? space[32] : space[24];
}

export function chatColumnCap(
  width: ChatWidth,
  rail: boolean,
): number | undefined {
  if (width === "wide") return undefined;
  return (
    readingWidths[width] + 2 * (chatGutter + (rail ? railInset(width) : 0))
  );
}

/** Tasks, temporary chats and subagent transcripts share the live appearance preferences. */
export const ChatColumn = context<() => { width: ChatWidth; rail: boolean }>(
  () => ({ width: defaultChatWidth, rail: true }),
);

export function useChatColumn(layout: () => Layout, hasOutline: () => boolean) {
  const column = ChatColumn();
  return computed(() => {
    const { width } = column();
    const rail = column().rail && layout() !== "phone" && hasOutline();
    const inset =
      layout() !== "phone" && (width === "compact" || width === "comfortable");
    return {
      style: {
        width: inset && !rail ? readingShare : "100%",
        paddingHorizontal: rail ? railInset(width) : 0,
        maxWidth: chatColumnCap(width, rail),
        alignSelf: "center",
      },
      rail,
    } as const;
  });
}
