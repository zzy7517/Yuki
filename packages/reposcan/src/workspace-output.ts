import { gitRaw, gitTotals, gitWorking } from "@yuki/native";
import {
  type WorkspaceChangeView,
  type WorkspaceStatusView,
} from "@yuki/client-contracts";

import type { StatusEntry } from "./workspace-types";

export {
  gitStatus as readStatusOutput,
  gitNumstat as parseNumstat,
} from "@yuki/native";

export const CHANGES_MAX = 1000;
export const UNCOUNTED_MAX = 200;
/** List the workspace and look up individual changes with the same untracked-file policy. */
export function workspaceStatusArgs(paths?: readonly string[]): string[] {
  return [
    "status",
    "--porcelain=v1",
    "-z",
    ...(paths === undefined ? ["--branch"] : []),
    "--untracked-files=all",
    "--",
    ...(paths ?? ["."]),
  ];
}

export function rowsOf(out: string): string[] {
  const rows = out.split("\n");
  if (rows.at(-1) === "") {
    rows.pop();
  }
  return rows;
}

export interface LineCount {
  plus: number;
  minus: number;
  truncated?: true;
}
export type LineCounts = Map<string, LineCount>;
export type Summary = NonNullable<WorkspaceStatusView["summary"]>;

/** Count paths before truncation. A staged deletion and its untracked replacement share a path. */
export function summarize(
  scope: Summary["scope"],
  changes: readonly WorkspaceChangeView[],
  complete: boolean,
  paths: readonly StatusEntry[] = changes,
): Summary {
  const files = paths.some((file) => file.change === "untracked")
    ? new Set(paths.map((entry) => entry.path)).size
    : paths.length;
  const { plus, minus } = gitTotals(changes);
  return {
    scope,
    files,
    plus,
    minus,
    complete: complete && files === paths.length,
  };
}

/** Both transports interpret the same status and numstat. Only reading new files differs. */
export async function statusChanges(
  entries: readonly StatusEntry[],
  counted: LineCounts,
  countNewFiles: (paths: string[]) => Promise<LineCounts>,
): Promise<
  Pick<WorkspaceStatusView, "changes" | "plus" | "minus" | "truncated"> & {
    summary: Summary;
  }
> {
  const fresh = gitWorking(entries, counted, UNCOUNTED_MAX, CHANGES_MAX);
  const newLines: LineCounts =
    fresh.length > 0 ? await countNewFiles(fresh) : new Map();
  const { changes, complete, truncated } = gitWorking(
    entries,
    counted,
    UNCOUNTED_MAX,
    CHANGES_MAX,
    newLines,
  );
  const summary = summarize("working", changes, complete, entries);
  return {
    changes,
    plus: summary.plus,
    minus: summary.minus,
    truncated,
    summary,
  };
}

/** Parse `git rev-list --left-right --count <target>...<head>` output (`<behind>\t<ahead>`). */
export function parseAheadBehind(
  out: string,
): { ahead: number; behind: number } | undefined {
  const parts = out.trim().split(/\s+/u);
  if (parts.length !== 2) {
    return undefined;
  }
  const behind = Number(parts[0]);
  const ahead = Number(parts[1]);
  if (
    !Number.isSafeInteger(behind) ||
    !Number.isSafeInteger(ahead) ||
    behind < 0 ||
    ahead < 0
  ) {
    return undefined;
  }
  return { ahead, behind };
}

export function parseRawAndNumstat(out: string): WorkspaceChangeView[] {
  return gitRaw(out, true);
}
export function parseRawEntries(
  out: string,
): Map<string, Pick<WorkspaceChangeView, "change" | "from">> {
  return gitRaw(out, false);
}
