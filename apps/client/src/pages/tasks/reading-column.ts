import { computed, context } from "nsh";
import type { Layout } from "../../components/theme";
import { space } from "../../components/tokens";

export const chatWidths = [
  "extra-narrow",
  "compact",
  "comfortable",
  "standard",
  "wide",
] as const;
export type ChatWidth = (typeof chatWidths)[number];
export const defaultChatWidth: ChatWidth = "comfortable";

/** All conversations in this workspace, including a task and its temporary chats,
 * take their measurements from the same live appearance preferences. */
export const ChatColumn = context<
  () => {
    width: ChatWidth;
    sidebarCollapsed: boolean;
    rail: boolean;
  }
>(() => ({ width: defaultChatWidth, sidebarCollapsed: false, rail: false }));

/** Allow 4% of the available middle pane on either side before applying the cap.
 * The list and composer also keep their own 16px gutters. */
const readingShare = "92%";

export function useChatColumn(layout: () => Layout) {
  const column = ChatColumn();
  return computed(() => {
    const { width, sidebarCollapsed, rail } = column();
    const narrowStandard = width === "standard" && sidebarCollapsed;
    // Preserve the order of the width choices even when a second panel takes space.
    const inset =
      layout() !== "phone" && width !== "wide" && width !== "standard";
    return {
      style: {
        width: inset ? readingShare : "100%",
        maxWidth: chatColumnCap(width, sidebarCollapsed, rail),
        alignSelf: "center",
      },
      // The list supplies the gutters. Legacy narrow and standard columns also inset each message.
      compact:
        layout() === "tablet" ||
        narrowStandard ||
        width === "comfortable" ||
        width === "wide",
      alignComposer: narrowStandard,
      rail,
    } as const;
  });
}

/** The list gutters surround the reading area. The optional message rail sits in the right one. */
export const chatGutters = {
  left: space[16],
  right: space[16],
  rail: space[64],
} as const;

/** The chat column's widths, the steps Appearance offers. On the 4px grid. */
const chatColumnCaps = {
  extraNarrow: 600,
  compact: 640,
  comfortable: 768,
  standardNarrow: 960,
  standard: 1120,
} as const;

/**
 * The chat column's cap for a setting, or `undefined` when the setting is
 * "full" (no cap). `sidebarCollapsed` is the desktop icon rail, which draws
 * the standard width one step in.
 */
export function chatColumnCap(
  width: ChatWidth,
  sidebarCollapsed: boolean,
  messageRail = false,
): number | undefined {
  if (width === "wide") return undefined;
  if (width === "extra-narrow") return chatColumnCaps.extraNarrow;
  if (width === "compact") return chatColumnCaps.compact;
  if (width === "comfortable")
    return (
      chatColumnCaps.comfortable +
      chatGutters.left +
      (messageRail ? chatGutters.rail : chatGutters.right)
    );
  if (width === "standard" && sidebarCollapsed)
    return chatColumnCaps.standardNarrow;
  return chatColumnCaps.standard;
}
