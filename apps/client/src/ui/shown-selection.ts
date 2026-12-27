import { cleanup, Clipboard, keymap, signal } from "nsh";

/** A selection in a shown text: whose it is, when it was made and the text as it reads. */
interface ShownSelection {
  owner: object;
  /** Its place among the selections made (`selectionMade`). */
  made: number;
  read: () => string;
}

const current = signal<ShownSelection | undefined>();
let made = 0;
let unbindCopy: (() => void) | undefined;

/** A number for a selection made now, larger than every earlier one's. */
export const selectionMade = (): number => ++made;

/** On macOS a focused RichEditor receives ⌘C even after text is selected elsewhere.
 * Its copy handler compares selection order to choose which text to copy (#385). */
export const shownSelection = (): ShownSelection | undefined => current();

export async function copyShown(shown: ShownSelection): Promise<void> {
  try {
    await Clipboard.writeText(shown.read());
  } catch {
    // The key also passes through to the platform's Copy action.
  }
}

function syncCopyBinding(): void {
  if (current()) {
    if (!unbindCopy) {
      unbindCopy = keymap.bind(
        "mod+c",
        () => {
          const shown = current();
          if (shown) {
            void copyShown(shown);
          }
        },
        { passThrough: true },
      );
    }
    return;
  }
  if (unbindCopy) {
    const stop = unbindCopy;
    unbindCopy = undefined;
    stop();
  }
}

/** Called by a shown text when its selection changes; `text` empty means it has none now. */
export function selectShown(
  owner: object,
  text: string,
  read: () => string,
): void {
  if (text) {
    current.set({ owner, made: selectionMade(), read });
    syncCopyBinding();
  } else {
    forgetShown(owner);
  }
}

/** The shown text `owner` has no selection any more (it changed or it is gone). */
function forgetShown(owner: object): void {
  if (current()?.owner !== owner) {
    return;
  }
  current.set(undefined);
  syncCopyBinding();
}

/**
 * A shown text's part in copying: while its selection is the current one, a single shared
 * `mod+c` binding copies it as it reads, wherever the focus is, except in a text input (an editor
 * copies it itself, in `copyAround`, and a terminal keeps Ctrl+C as SIGINT). On macOS a view that
 * takes the focus on a press (the chat's transcript, a stop of the keyboard focus) has it once the
 * user selected in a reply, and the platform's Copy then copies nothing. The key goes on to the
 * platform as well (whose copy this one replaces once it is written). Its selection is forgotten
 * when the text goes.
 */
export function takeShownCopies(owner: object): void {
  cleanup(() => {
    forgetShown(owner);
  });
}
