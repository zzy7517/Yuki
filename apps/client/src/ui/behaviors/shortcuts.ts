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
  /** Moves keyboard focus to the next / previous workspace region. */
  focusNext: "f6",
  focusPrev: "shift+f6",
  focusNextBrowser: "mod+f6",
  focusPrevBrowser: "mod+shift+f6",
  /** Opens in-conversation timeline search. */
  find: "mod+f",
  /** Sends the current chat message or inserts a newline. */
  send: "enter",
  newLine: "shift+enter",
  /** IntelliJ IDEA's default workspace navigation keys. */
  files: "ctrl+shift+n",
  filesMac: "cmd+shift+o",
  workspaceSearch: "mod+shift+f",
  definition: "mod+b",
  definitionFunctionKey: "f12",
  references: "alt+f7",
  codeBack: "mod+alt+left",
  codeBackMac: "cmd+[",
  /** Saves what is being edited: a file in the workspace, a skill. */
  save: "mod+s",
  /** Closes the active workspace tab (macOS and web). */
  closeTab: "cmd+w",
  /** Steps to the next / previous hunk in a diff view. */
  diffNext: "f7",
  diffPrev: "shift+f7",
  /** Steps through pending items in the review drawer. */
  reviewPrev: "[",
  reviewNext: "]",
  reviewPrevAlt: "alt+up",
  reviewNextAlt: "alt+down",
  /** Sends a form's field, where Enter starts a new line; leaves a code block. */
  modEnter: "mod+enter",
  /** Fill the empty chat draft with the suggested next message. */
  acceptSuggestion: "Tab",
} as const;
