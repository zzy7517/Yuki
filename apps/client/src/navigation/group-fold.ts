import type { GroupSectionName } from "./group-sections";
import { createStoredSignal } from "../services/stored";

/**
 * Which of the sidebar's headings are folded, kept on this device like the sort is
 * (`./group-sort-preference`). The archived one starts folded: it is the foot of the list, not
 * its front; working starts open. A folded heading still shows what is unread and the group
 * that is open (`shownWhenFolded`), so folding hides the quiet rows only.
 *
 * A stored `waiting` or `other` is not read. Those headings are gone, and the list under
 * working has none of its own to fold.
 */
const key = "yuki.groups-folded.v1";

const names: readonly GroupSectionName[] = ["working", "archived"];

/** The sections a stored choice names, or none when what was stored is not one. */
function entriesIn(raw: string): Record<string, boolean> {
  try {
    const saved: unknown = JSON.parse(raw);
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) {
      return {};
    }
    const held = saved as Record<string, unknown>;
    return Object.fromEntries(
      names
        .filter((name) => typeof held[name] === "boolean")
        .map((name) => [name, held[name] as boolean]),
    );
  } catch {
    return {};
  }
}

const folded = createStoredSignal<Readonly<Record<string, boolean>>>({
  key,
  initial: {},
  parse: entriesIn,
});

export function sectionFolded(section: GroupSectionName): boolean {
  return folded.get()[section] ?? section === "archived";
}

export function setSectionFolded(
  section: GroupSectionName,
  value: boolean,
): void {
  folded.set({ ...folded.get(), [section]: value });
}
