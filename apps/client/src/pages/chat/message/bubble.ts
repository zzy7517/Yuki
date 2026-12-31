import { space, border } from "../../../ui";
import { type MessageView, isPictureType } from "@yuki/client-contracts";
import { type Signal, signal } from "nsh";
import { PictureModes as usePictureModes } from "../../../services/picture-mode";
import { attachmentsOf } from "./content";
import { pasteBlocksOf } from "@yuki/client-contracts/composer-draft";

const bubbleShare = { phone: 0.84, desktop: 0.72 } as const;
export const bubbleWidth = {
  phone: `${bubbleShare.phone * 100}%`,
  desktop: `${bubbleShare.desktop * 100}%`,
} as const;
export const bubbleBorderAndPadding = 2 * (space[16] + border.hair);

export function bubbleLayout(
  phone: () => boolean,
  messages: () => MessageView[],
): {
  rowWidth: Signal<number>;
  measured: () => boolean;
  lineRoom: () => number;
  share: () => number;
  holdsChip: () => boolean;
} {
  const rowWidth = signal(0);
  const share = (): number =>
    phone() ? bubbleShare.phone : bubbleShare.desktop;
  const measured = (): boolean => rowWidth() > 0;
  const lineRoom = (): number =>
    measured() ? Math.max(0, rowWidth() * share() - bubbleBorderAndPadding) : 0;
  const pictureModes = usePictureModes();
  const holdsChip = (): boolean => {
    const compact = pictureModes.mode() !== "expanded";
    return messages().some(
      (message) =>
        attachmentsOf(message).some(
          (file) => compact || !isPictureType(file.contentType),
        ) ||
        Boolean(pasteBlocksOf(message.data, message.text)) ||
        (compact && message.text.includes("![")),
    );
  };
  return { rowWidth, share, measured, lineRoom, holdsChip };
}
