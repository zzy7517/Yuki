import { cleanup, keymap, signal, Storage } from "nsh";
import { uiText } from "../../i18n";
import { createStoredSignal } from "../../services/stored";
import { popupShowing } from "./dismissable";
import { shortcuts } from "./shortcuts";

export const workspaceActions = [
  "files",
  "workspaceSearch",
  "definition",
  "references",
  "codeBack",
] as const;
export type WorkspaceAction = (typeof workspaceActions)[number];
type Overrides = Partial<Record<WorkspaceAction, string>>;

const titles = {
  files: "workspaceSearchFiles",
  workspaceSearch: "workspaceSearchContents",
  definition: "workspaceDefinition",
  references: "workspaceReferences",
  codeBack: "workspaceGoBack",
} as const;

export function actionName(action: WorkspaceAction): string {
  return uiText(titles[action]);
}

export function defaultKeys(action: WorkspaceAction): readonly string[] {
  // Follow nsh's choice of Command or Control, including in a browser on a Mac.
  const mac = keymap.label("mod+o") === keymap.label("cmd+o");
  if (mac && action === "files") {
    return [shortcuts.filesMac];
  }
  if (mac && action === "codeBack") {
    return [shortcuts.codeBackMac, shortcuts.codeBack];
  }
  if (action === "definition") {
    return [shortcuts.definition, shortcuts.definitionFunctionKey];
  }
  return [shortcuts[action]];
}

// Only overrides are stored. An empty string explicitly disables the action's keyboard binding.
function keysFor(
  action: WorkspaceAction,
  overrides: Overrides,
): readonly string[] {
  const key = overrides[action];
  if (key === undefined) {
    return defaultKeys(action);
  }
  return key ? [key] : [];
}

const reserved = [
  shortcuts.palette,
  shortcuts.zen,
  shortcuts.find,
  shortcuts.save,
  shortcuts.modEnter,
  "mod+a",
  "mod+c",
  "mod+v",
  "mod+x",
  "mod+z",
  "mod+shift+z",
  "mod+y",
  "mod+w",
  "f6",
  "shift+f6",
  "mod+f6",
  "mod+shift+f6",
  "f7",
  "shift+f7",
  "alt+up",
  "alt+down",
];

// Compare platform labels so "mod" and a recorded Command/Control count as the same key.
function invalidKey(
  key: string,
): "shortcutReserved" | "shortcutModifier" | undefined {
  if (!key) {
    return undefined;
  }
  if (
    key.length > 64 ||
    (!/(?:^|\+)(?:cmd|ctrl|alt|mod)\+/u.test(key) &&
      !/^(?:shift\+)?f\d+$/u.test(key))
  ) {
    return "shortcutModifier";
  }
  try {
    const label = keymap.label(key);
    if (reserved.some((one) => keymap.label(one) === label)) {
      return "shortcutReserved";
    }
    // nsh rejects invalid and system-reserved combinations at bind time.
    const release = keymap.bind(key, () => {});
    release();
  } catch {
    return "shortcutReserved";
  }
  return undefined;
}

function conflict(
  action: WorkspaceAction,
  values: Overrides,
): WorkspaceAction | undefined {
  const labels = new Set(
    keysFor(action, values).map((key) => keymap.label(key)),
  );
  return workspaceActions.find(
    (other) =>
      other !== action &&
      keysFor(other, values).some((key) => labels.has(keymap.label(key))),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const storageKey = "yuki.workspace.shortcuts.v1";
const issue = signal<
  | "shortcutInvalid"
  | "shortcutReadFailed"
  | "shortcutWriteFailed"
  | "shortcutBackupFailed"
>();
let invalidRaw: string | null = null;

function parse(raw: string): Overrides {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  let values: Overrides = {};
  let invalid = false;
  if (isRecord(parsed)) {
    for (const action of workspaceActions) {
      const key = parsed[action];
      if (key === undefined) {
        continue;
      }
      if (typeof key === "string" && !invalidKey(key)) {
        values[action] = key;
      } else {
        invalid = true;
      }
    }
    // Validate the whole mapping so exchanging two shortcuts survives a restart.
    const collides = workspaceActions.some((action) =>
      conflict(action, values),
    );
    if (!invalid && !collides) {
      return values;
    }
    if (collides) {
      values = {};
    }
  }
  invalidRaw = raw;
  issue.set("shortcutInvalid");
  return values;
}

const stored = createStoredSignal<Overrides>({
  key: storageKey,
  initial: {},
  parse,
  onError: (operation) => {
    issue.set(
      operation === "read" ? "shortcutReadFailed" : "shortcutWriteFailed",
    );
  },
});

export const shortcutProblem = (): string | undefined => {
  const problem = issue();
  return problem && uiText(problem);
};
export const shortcutsReady = (): boolean =>
  stored.loaded() &&
  (issue() === undefined || issue() === "shortcutWriteFailed");
export const canResetShortcuts = (): boolean =>
  stored.loaded() &&
  issue() !== "shortcutReadFailed" &&
  (issue() !== undefined || Object.keys(stored.get()).length > 0);
export const shortcutOverrides = (): Overrides => stored.get();
export async function resetShortcuts(): Promise<void> {
  if (!canResetShortcuts()) {
    return;
  }
  if (invalidRaw !== null) {
    try {
      await Storage.setItem(`${storageKey}.invalid`, invalidRaw);
    } catch {
      issue.set("shortcutBackupFailed");
      return;
    }
    invalidRaw = null;
  }
  issue.set(undefined);
  stored.set({});
}

export function setShortcut(
  action: WorkspaceAction,
  key?: string,
): string | undefined {
  if (!shortcutsReady()) {
    return shortcutProblem();
  }
  const next = { ...stored.get() };
  if (key === undefined) {
    delete next[action];
  } else {
    const error = invalidKey(key);
    if (error) {
      return uiText(error);
    }
    next[action] = key;
  }
  const other = conflict(action, next);
  if (other) {
    return uiText("shortcutConflict", { name: actionName(other) });
  }
  issue.set(undefined);
  stored.set(next);
  return undefined;
}

export function shortcutKeys(action: WorkspaceAction): readonly string[] {
  return keysFor(action, stored.get());
}

export function shortcutHint(action: WorkspaceAction): string {
  const label = actionName(action);
  const keys = shortcutKeys(action)
    .map((key) => keymap.label(key))
    .join(" / ");
  return keys ? `${label} · ${keys}` : label;
}

/** Call in the focused editor's or visible file pane's effect so rebinding removes old keys. */
export function bindWorkspaceShortcut(
  action: WorkspaceAction,
  run: () => void,
): void {
  if (popupShowing()) {
    return;
  }
  for (const key of shortcutKeys(action)) {
    cleanup(keymap.bind(key, run, { when: "always", overFocused: true }));
  }
}
