import { signal } from "nsh";

/**
 * Tracks whether a code editor currently holds keyboard focus so conversation-level shortcuts
 * such as `Cmd/Ctrl+F` yield to the editor's own find workflow instead of hijacking it.
 */
const activeCodeEditors = signal(0);

export function enterCodeEditorFocus(): void {
  activeCodeEditors.update((count) => count + 1);
}

export function leaveCodeEditorFocus(): void {
  activeCodeEditors.update((count) => Math.max(0, count - 1));
}

export function isCodeEditorFocused(): boolean {
  return activeCodeEditors() > 0;
}
