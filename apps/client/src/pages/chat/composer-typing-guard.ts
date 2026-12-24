import { cleanup, signal } from "nsh";
import { overlayShowing } from "../../ui/behaviors/dismissable";

/**
 * Duration after the most recent keystroke during which the user is considered
 * actively typing in a composer. Newly arriving approval/question cards must
 * stay quietly docked without stealing focus or global single-key shortcuts.
 */
export const TYPING_GUARD_WINDOW_MS = 800;

let lastKeystrokeAt = 0;
const activeComposing = new Set<symbol>();

/** Whether any composer currently has an active IME composition or recent keystroke (< 800ms). */
export function isComposerTypingActive(now: number = Date.now()): boolean {
  if (activeComposing.size > 0) return true;
  if (lastKeystrokeAt <= 0) return false;
  const elapsed = now - lastKeystrokeAt;
  return elapsed >= 0 && elapsed < TYPING_GUARD_WINDOW_MS;
}

/** Test-only helper to reset shared typing guard state between isolated tests. */
export function resetComposerTypingGuardForTest(): void {
  lastKeystrokeAt = 0;
  activeComposing.clear();
}

export interface ComposerTypingGuard {
  /** Record a user keystroke / document edit in the focused composer. */
  noteKeystroke: () => void;
  /** Sync IME composition state for this composer instance. */
  setComposing: (value: boolean) => void;
  /** Sync focus state for this composer instance. */
  setFocused: (value: boolean) => void;
  /** Whether this composer is currently within the 800ms typing window or composing. */
  isTyping: () => boolean;
  /** Whether this composer is currently composing with an IME. */
  composing: () => boolean;
  /** Whether this composer is currently focused. */
  focused: () => boolean;
  /** Quiet non-focus-stealing notice shown when a card docks while typing/composing. */
  dockedNotice: () => boolean;
  /** Dismiss the docked notice manually (e.g., once the user finishes or clicks). */
  clearDockedNotice: () => void;
  /**
   * Observe `deferFocus` transitions (e.g., an approval or question card arriving).
   * When `deferFocus` becomes true while the user is actively typing/composing or focused,
   * keep the card quietly docked and preserve editor focus without interrupting IME.
   */
  onDeferFocusChange: (
    nextDeferFocus: boolean,
    restoreFocus: () => void,
    isEditorFocused: () => boolean,
  ) => void;
  /** Release this composer's composing token on unmount. */
  dispose: () => void;
}

/**
 * Tracks active typing (< 800ms since last keystroke) and IME composition state
 * for one composer instance, sharing activity with `card-keys.ts` so arriving
 * approval/question cards never steal focus or hijack global shortcuts.
 */
export function createComposerTypingGuard(options?: {
  now?: () => number;
  initialDeferFocus?: boolean;
}): ComposerTypingGuard {
  const now = options?.now ?? Date.now;
  const token = Symbol("composer-typing-guard");
  const composing = signal(false);
  const focused = signal(false);
  const dockedNotice = signal(false);
  let localLastKeystrokeAt = 0;
  let lastDeferFocus = Boolean(options?.initialDeferFocus);
  let disposed = false;

  const isTyping = () => {
    if (composing()) return true;
    if (localLastKeystrokeAt <= 0) return false;
    const elapsed = now() - localLastKeystrokeAt;
    return elapsed >= 0 && elapsed < TYPING_GUARD_WINDOW_MS;
  };

  function noteKeystroke() {
    if (disposed) return;
    const ts = now();
    localLastKeystrokeAt = ts;
    if (ts > lastKeystrokeAt) lastKeystrokeAt = ts;
  }

  function setComposing(value: boolean) {
    if (disposed) return;
    composing.set(value);
    if (value) activeComposing.add(token);
    else activeComposing.delete(token);
  }

  function setFocused(value: boolean) {
    if (disposed) return;
    focused.set(value);
  }

  function clearDockedNotice() {
    dockedNotice.set(false);
  }

  function onDeferFocusChange(
    nextDeferFocus: boolean,
    restoreFocus: () => void,
    isEditorFocused: () => boolean,
  ) {
    const arrived = !lastDeferFocus && nextDeferFocus;
    lastDeferFocus = nextDeferFocus;
    if (!nextDeferFocus) {
      dockedNotice.set(false);
      return;
    }
    if (!arrived) return;
    const active = composing() || isTyping() || focused();
    if (!active) return;
    dockedNotice.set(true);
    // Preserve focus if mounting the docked card above caused a transient blur,
    // without touching an active IME composition or an explicitly opened overlay.
    queueMicrotask(() => {
      if (disposed || overlayShowing()) return;
      if (!isEditorFocused() && (composing() || isTyping() || focused())) {
        restoreFocus();
      }
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    activeComposing.delete(token);
    composing.set(false);
    focused.set(false);
    dockedNotice.set(false);
  }

  return {
    noteKeystroke,
    setComposing,
    setFocused,
    isTyping,
    composing,
    focused,
    dockedNotice,
    clearDockedNotice,
    onDeferFocusChange,
    dispose,
  };
}

/** Reactive-scope wrapper around `createComposerTypingGuard` that disposes on unmount. */
export function useComposerTypingGuard(options?: {
  now?: () => number;
  initialDeferFocus?: boolean;
}): ComposerTypingGuard {
  const guard = createComposerTypingGuard(options);
  cleanup(() => guard.dispose());
  return guard;
}
