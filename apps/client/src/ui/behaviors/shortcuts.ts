/**
 * The shortcuts more than one place must agree on, each written once: where the key is bound
 * (`keymap.bind`) and where the interface names it. A keystroke is never shown as it is written.
 * `keymap.label(keystroke)` is: the key as this platform writes it (⌘ on a Mac and in a browser
 * on one, Ctrl elsewhere), so a hint always names the key that works.
 */
export const shortcuts = {
  /** Opens the command palette. */
  palette: "mod+k",
  /** Toggles transient Zen layout mode on desktop (hides/restores sidebars without overwriting preferences). */
  zen: "mod+.",
  /** Opens in-conversation timeline search. */
  find: "mod+f",
  /** Saves what is being edited: a file in the workspace, a skill. */
  save: "mod+s",
  /** Sends a form's field, where Enter starts a new line; leaves a code block. */
  modEnter: "mod+enter",
  /** Fill the empty chat draft with the suggested next message. */
  acceptSuggestion: "Tab",
} as const;
