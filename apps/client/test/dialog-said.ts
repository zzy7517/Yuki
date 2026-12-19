import type { AccessibilityNode } from "nsh/test";

/** What the tests read of an app that is open: its texts and its accessibility tree. */
interface Readable {
  texts(): string[];
  accessibility(selector?: string | null): AccessibilityNode | null;
}

/**
 * The texts the app shows now and did not show in `page`, sorted. A count is kept: a word
 * twice is not a word once.
 */
export function addedTexts(app: Readable, page: readonly string[]): string[] {
  const rest = [...page];
  const added: string[] = [];
  for (const text of app.texts()) {
    const at = rest.indexOf(text);
    if (at === -1) {
      added.push(`text: ${text}`);
    } else {
      rest.splice(at, 1);
    }
  }
  return added.sort();
}

/**
 * What a dialog says and offers to press, without the order a skin draws it in. A classic
 * window (XP, Windows 98) puts its title and its Close button first; the default header comes
 * last. So the list is sorted, and holds every text the dialog adds to the page and every node
 * of its tree with its state: a skin that changes a word, a choice, or whether one can be
 * pressed is caught by comparing two of these.
 *
 * `page` is what the app showed before the dialog was opened. One dialog is to be open, or
 * `dialog` names the one asked for among a few (`role:dialog >> nth=1`).
 */
export function saidInDialog(
  app: Readable,
  page: readonly string[],
  dialog = "role:dialog",
): string[] {
  const said = addedTexts(app, page);
  const walk = (node: AccessibilityNode): void => {
    said.push(
      [
        node.role ?? "",
        node.label ?? node.name,
        node.selected ? "selected" : "",
        node.checked ?? "",
        node.pressed ?? "",
        node.disabled ? "disabled" : "",
        node.value ?? "",
        node.expanded == null ? "" : String(node.expanded),
      ].join(" | "),
    );
    for (const child of node.children) {
      walk(child);
    }
  };
  const tree = app.accessibility(dialog);
  if (tree) {
    walk(tree);
  }
  return said.sort();
}
