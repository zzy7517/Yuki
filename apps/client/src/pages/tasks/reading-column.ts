import type { ChatWidth } from "../settings/appearance";

/**
 * The chat column's cap, the widths Appearance offers. "Full" has no cap.
 * The desktop icon rail draws the standard width one step in.
 */

/** The chat column's widths, the steps Appearance offers. On the 4px grid. */
const chatColumnCaps = {
  extraNarrow: 600,
  compact: 640,
  standardNarrow: 720,
  standard: 1040,
} as const;

/**
 * The chat column's cap for a setting, or `undefined` when the setting is
 * "full" (no cap). `sidebarCollapsed` is the desktop icon rail, which draws
 * the standard width one step in.
 */
export function chatColumnCap(
  width: ChatWidth,
  sidebarCollapsed: boolean,
): number | undefined {
  if (width === "wide") {
    return undefined;
  }
  if (width === "extra-narrow") {
    return chatColumnCaps.extraNarrow;
  }
  if (width === "compact") {
    return chatColumnCaps.compact;
  }
  if (width === "standard" && sidebarCollapsed) {
    return chatColumnCaps.standardNarrow;
  }
  return chatColumnCaps.standard;
}
