import { signal, Storage } from "nsh";
import type { GroupSectionName } from "./group-sections";

/**
 * Which of the sidebar's headings are folded, kept on this device like the sort is
 * (`./group-sort-preference`). The archived one starts folded: it is the foot of the list, not
 * its front; working starts open. A folded heading still shows what is unread and the group
 * that is open (`shownWhenFolded`), so folding hides the quiet rows only.
 *
 * A stored `waiting` or `other` is not read. Those headings are gone, and the list under
 * working has none of its own to fold.
 */
const key = "eta.groups-folded.v1";

const names: readonly GroupSectionName[] = ["working", "archived"];

const folded = signal<Readonly<Record<string, boolean>>>({});

let loaded = false;
let chosen = false;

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

function load(): void {
  if (loaded) {
    return;
  }
  loaded = true;
  void Storage.getItem(key)
    .then((raw) => {
      // A choice made before storage answered is newer than what it held.
      if (chosen || !raw) {
        return;
      }
      folded.set(entriesIn(raw));
    })
    .catch(() => {});
}

export function sectionFolded(section: GroupSectionName): boolean {
  load();
  return folded()[section] ?? section === "archived";
}

export function setSectionFolded(
  section: GroupSectionName,
  value: boolean,
): void {
  load();
  chosen = true;
  const next = { ...folded(), [section]: value };
  folded.set(next);
  void Storage.setItem(key, JSON.stringify(next)).catch(() => {});
}
