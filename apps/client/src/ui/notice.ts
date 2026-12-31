import type { IconName } from "./icons";
import type { light } from "./theme";

export type NoticeTone = "info" | "success" | "warning" | "danger" | "neutral";

/** Alerts and banners share severity, glyphs and text contrast across themes. */
export interface NoticeStyle {
  text: keyof typeof light;
  icon: keyof typeof light;
  defaultIcon?: IconName;
}

export const noticeStyles: Record<NoticeTone, NoticeStyle> = {
  info: { text: "ink", icon: "blue", defaultIcon: "info" },
  success: { text: "ink", icon: "green", defaultIcon: "check" },
  warning: { text: "warningInk", icon: "warning", defaultIcon: "warning" },
  danger: { text: "red", icon: "red", defaultIcon: "warning" },
  neutral: { text: "ink", icon: "mutedInk" },
};
