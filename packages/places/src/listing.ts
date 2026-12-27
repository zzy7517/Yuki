import type { PlaceEntry, PlaceListing } from "@yuki/client-contracts";
import { byName } from "@yuki/reposcan/scan";
import type { PathRules } from "./rules";
import type { FsEntry } from "./system";

export const MAX_LISTED = 1000;

/** Hidden on Windows without a dot: what Explorer hides in a home and at a drive's root. */
const WINDOWS_HIDDEN = new Set([
  "appdata",
  "application data",
  "local settings",
  "programdata",
  "recovery",
  "system volume information",
  "config.msi",
  "documents and settings",
  "msocache",
  "perflogs",
]);

export function isHiddenEntry(rules: PathRules, entry: FsEntry): boolean {
  if (entry.name.startsWith(".")) {
    return true;
  }
  return (
    rules.flavor === "win32" &&
    (entry.kind === "link-directory" ||
      entry.name.startsWith("$") ||
      WINDOWS_HIDDEN.has(entry.name.toLowerCase()))
  );
}

/** A shell probe may already know whether a directory has a Git marker. */
export interface ListingEntry extends FsEntry {
  readonly git?: boolean;
}

interface ListingInput {
  readonly rules: PathRules;
  readonly path: string;
  readonly entries: readonly ListingEntry[];
  readonly files: boolean;
  readonly drives?: string[];
  readonly truncated?: boolean;
  readonly isRepository?: (path: string) => Promise<boolean>;
}

/**
 * Keep directories before files and visible entries first when applying the cap.
 * Then show the retained entries alphabetically within each kind. Only retained
 * directories need a local Git probe. SSH already provides those answers.
 */
export async function makePlaceListing(
  input: ListingInput,
): Promise<PlaceListing> {
  const { rules, path, files } = input;
  const candidates = [];
  for (const entry of input.entries) {
    const file = entry.kind === "file" || entry.kind === "link-other";
    if (file && !files) {
      continue;
    }
    candidates.push({ entry, file, hidden: isHiddenEntry(rules, entry) });
  }
  candidates.sort(
    (a, b) =>
      Number(a.file) - Number(b.file) ||
      Number(a.hidden) - Number(b.hidden) ||
      byName(a.entry.name, b.entry.name),
  );
  const entries = await Promise.all(
    candidates
      .slice(0, MAX_LISTED)
      .map(async ({ entry, file, hidden }): Promise<PlaceEntry> => {
        const at = rules.join(path, entry.name);
        const git = file
          ? false
          : (entry.git ?? (await input.isRepository?.(at)) ?? false);
        const listed: PlaceEntry = {
          path: at,
          display: rules.display(at),
          name: entry.name,
          hidden,
          git,
          projectId: null,
        };
        if (file) {
          listed.kind = "file";
        }
        return listed;
      }),
  );
  entries.sort(
    (a, b) =>
      Number(a.kind === "file") - Number(b.kind === "file") ||
      byName(a.name, b.name),
  );
  const parent = rules.parent(path);
  return {
    path,
    display: rules.display(path),
    parent:
      parent === null ? null : { path: parent, display: rules.display(parent) },
    crumbs: rules.crumbs(path),
    entries,
    truncated: input.truncated === true || candidates.length > MAX_LISTED,
    drives: input.drives ?? [],
  };
}
