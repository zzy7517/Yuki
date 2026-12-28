import { limitDiff, unifiedDiff } from "@yuki/native";
import type { WorkspaceDiffView } from "@yuki/client-contracts";

export {
  diffSections as splitMultiDiff,
  limitDiff as boundedDiff,
} from "@yuki/native";
export const LINE_CHARS_MAX = 2000;
export const DIFF_LINES_MAX = 2500;

/** Provider patches omit the Git header. Apply the same escaped JSON budget
 * as for local tracked and untracked files before forming a batch. */
export function readDiffOutput(
  path: string,
  out: string,
  format: "git" | "patch" = "git",
): WorkspaceDiffView | undefined {
  const diff = unifiedDiff(
    path,
    out,
    format === "patch",
    LINE_CHARS_MAX,
    DIFF_LINES_MAX,
  );
  return diff && limitDiff(diff);
}
