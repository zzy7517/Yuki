import { context } from "nsh";
import { createStoredSignal } from "./stored";

// Settings › Appearance › Images in messages, kept on this device. Compact: a picture is its name
// where it was put, its thumbnail on hover (desktops) and the picture on a press. Expanded: no
// name in the text; 180-wide cards under it. Only shown text follows it (messages, task
// descriptions, routine reports, tool screenshots); an editor always shows the name.

type PictureMode = "compact" | "expanded";

export const pictureModes = ["compact", "expanded"] as const;

const storageKey = "yuki.messages.pictures";

export function createPictureMode(): {
  mode: () => PictureMode;
  set(next: PictureMode): void;
} {
  const mode = createStoredSignal<PictureMode>({
    key: storageKey,
    initial: "compact",
    eager: true,
    parse: (stored) =>
      stored === "compact" || stored === "expanded" ? stored : undefined,
  });
  return {
    mode: () => mode.get(),
    set(next: PictureMode): void {
      mode.set(next);
    },
  };
}

/** How pictures in shown text look on this device; compact where nothing provides it. */
export const PictureModes = context<ReturnType<typeof createPictureMode>>({
  mode: () => "compact",
  set: () => {},
});
