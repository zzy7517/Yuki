import { context, keymap } from "nsh";
import {
  bindEscapeStack,
  dismissTop,
  topDismissable,
} from "../../ui/behaviors/dismissable";
import { isComposerTypingActive } from "./composer-typing-guard";

/**
 * The window-level keys of a card that stands in for the composer (a question, a proposal):
 * Enter sends (a question's pick, a proposal's approval), Esc answers "No answer" (or declines),
 * a digit picks that option. They act only when nothing else takes the key (docs/DESIGN.md §12):
 *
 * - not while an editable field has the focus (`notEditing`), an input method composing included,
 *   since it composes in a field;
 * - not while the user is actively typing (< 800ms) or composing in a composer
 *   (`isComposerTypingActive`), even if focus momentarily shifts when a card docks;
 * - not while a menu, a popover or a dialog is open: Esc goes to that layer, as it does
 *   everywhere, and the others wait;
 * - not while the card is busy, and the card's own focused control keeps its Enter.
 *
 * Returns what `keymap.bind` does; the bindings go with the scope they were made in.
 */
export function bindCardKeys(keys: {
  enabled?: () => boolean;
  enter?: () => void;
  escape?: () => void;
  digit?: (digit: number) => void;
}) {
  const enabled = (): boolean => (keys.enabled ? keys.enabled() : true);
  /** Whether the card is the one to take a key: its own, with nothing open above it and no active composer typing. */
  const free = (): boolean =>
    enabled() && topDismissable() === "absent" && !isComposerTypingActive();
  const taken: Record<string, () => void> = {};
  if (keys.enter) {
    taken.enter = (): void => {
      if (free()) {
        keys.enter?.();
      }
    };
  }
  if (keys.escape) {
    taken.escape = (): void => {
      // Something is open above the card: it takes the Esc, as it does everywhere.
      if (topDismissable() !== "absent") {
        dismissTop();
        return;
      }
      if (isComposerTypingActive()) {
        return;
      }
      if (enabled()) {
        keys.escape?.();
      }
    };
  }
  // The stack's own Esc binding first, so this one is the newer and runs before it.
  bindEscapeStack();
  const unbinds: (() => void)[] = [];
  if (Object.keys(taken).length > 0) {
    unbinds.push(keymap.bind(taken, { when: "notEditing" }));
  }
  // A digit is the key the least expected: when the card does not take it, it goes on.
  const digits: Record<string, () => void> = {};
  if (keys.digit) {
    for (let digit = 1; digit <= 9; digit++) {
      digits[String(digit)] = (): void => {
        if (free()) {
          keys.digit?.(digit);
        }
      };
    }
  }
  if (Object.keys(digits).length > 0) {
    unbinds.push(
      keymap.bind(digits, { when: "notEditing", passThrough: true }),
    );
  }
  return (): void => {
    for (const unbind of unbinds) {
      unbind();
    }
  };
}

/** A card that stands in for the composer, by what it answers. */
export interface CardRef {
  kind: "question" | "proposal";
  id: string;
}

/**
 * Which of a conversation's cards takes the window's keys: one at most, since one key must not
 * answer two questions. The first one waiting, drawn in the transcript, except where the open
 * panel draws that one itself.
 */
export const CardKeys = context<(card: CardRef) => boolean>(() => false);
