/*
 * A worktree's verdict in the user's words: why it is kept, or what would take it away.
 *
 * The causes are the host's (`packages/client-contracts/src/workspaces.ts`, decided in one place by
 * `tasks/cleanup.ts`), so this is a sentence for each and nothing else: a page that decided why a
 * worktree stays would be a second copy of the rules.
 */
import type {
  WorkspaceCleanupRunRow,
  WorkspaceKeepCause,
  WorkspaceRule,
  WorkspaceView,
  WorkspaceVerdict,
} from "@yuki/client-contracts";
import { fileSize } from "@yuki/client-contracts/composer-draft";
import { uiText } from "../i18n";

/** The rule that takes a worktree away, in a sentence. */
function ruleText(rule: WorkspaceRule): string {
  return uiText(
    rule === "finished"
      ? "workspacesRuleFinished"
      : rule === "merged"
        ? "workspacesRuleMerged"
        : "workspacesRuleIdle",
  );
}

/** Why a worktree is kept, by the cause alone. A cause that counts its days is said by `verdictText` alone: it has no sentence without them. */
function causeText(cause: Exclude<WorkspaceKeepCause, "waiting">): string {
  switch (cause) {
    case "machine-offline":
      return uiText("workspacesKeepMachineOffline");
    case "missing":
      return uiText("workspacesKeepMissing");
    case "run-going":
      return uiText("workspacesKeepRunGoing");
    case "unreadable":
      return uiText("workspacesKeepUnreadable");
    case "rules-off":
      return uiText("workspacesKeepRulesOff");
    case "uncommitted":
      return uiText("workspacesKeepUncommitted");
    case "ignored-files":
      return uiText("workspacesKeepIgnoredFiles");
    case "leftover":
      return uiText("workspacesKeepLeftover");
    case "no-rule-matched":
      return uiText("workspacesKeepNoRule");
  }
}

/** What the rules would do with it, or did: one sentence, with the days a waiting rule counts. */
export function verdictText(verdict: WorkspaceVerdict): string {
  if (verdict.action === "remove") {
    return uiText("workspacesWouldGo", { rule: ruleText(verdict.rule) });
  }
  if (verdict.cause === "waiting") {
    return uiText("workspacesKeepWaiting", {
      elapsed: verdict.waiting?.elapsedDays ?? 0,
      after: verdict.waiting?.afterDays ?? 0,
    });
  }
  return causeText(verdict.cause);
}

/** What a removal by hand says of a worktree it kept: the verdict's own sentence, its days included. */
export function keptText(row: WorkspaceCleanupRunRow): string {
  return verdictText({
    action: "keep",
    cause: row.cause ?? "unreadable",
    ...(row.rule === undefined ? {} : { rule: row.rule }),
    ...(row.waiting === undefined ? {} : { waiting: row.waiting }),
  });
}

/** Whether the ignored files a removal would lose keep a worktree: there are some, or the check did not end. */
export const atRiskOf = (view: WorkspaceView): boolean => {
  const at = view.facts?.atRisk;
  return at !== null && at !== undefined && (at.count > 0 || !at.complete);
};

/** Shared LayerFS mount-slot threshold classification: >= 80% warning, full error. */
export function layerSlotSeverity(
  used: number,
  max: number,
): "normal" | "warning" | "full" {
  if (max <= 0 || used >= max) {
    return "full";
  }
  if (used * 5 >= max * 4) {
    return "warning";
  }
  return "normal";
}

/** Shared LayerFS mount-slot progress percentage (0–100). */
export function layerSlotPercent(used: number, max: number): number {
  if (max <= 0) {
    return 100;
  }
  return Math.min(100, Math.max(0, Math.round((used / max) * 100)));
}

/** One line of what a machine last said of a worktree: its size, its changes, the ignored files a removal would lose, and how far ahead it is. Of one that is not there, or that git would not say of, nothing: the verdict's line says that. */
export function factsText(view: WorkspaceView): string {
  const facts = view.facts;
  if (facts === null) {
    return uiText("workspacesNotScanned");
  }
  if (facts.state !== "present") {
    return "";
  }
  // B / KB / MB / GB are the same in both languages; `fileSize` already speaks them.
  const bytes = facts.layerfsOverlayBytes;
  let layer = "";
  if (bytes !== undefined) {
    layer =
      bytes !== null && Number.isSafeInteger(bytes) && bytes >= 0
        ? uiText("workspacesLayerOverlay", { size: fileSize(bytes) })
        : uiText("workspacesLayerUnknown");
  }
  const size =
    facts.sizeBytes === null
      ? ""
      : uiText(bytes === undefined ? "workspacesSize" : "workspacesLayerSize", {
          size: fileSize(facts.sizeBytes),
        });
  const changes = facts.changes;
  const work =
    changes === null
      ? uiText("workspacesChangesUnknown")
      : changes.staged === 0 &&
          changes.unstaged === 0 &&
          changes.untracked === 0
        ? uiText("workspacesClean")
        : uiText("workspacesChanges", {
            staged: changes.staged,
            unstaged: changes.unstaged,
            untracked: changes.untracked,
          });
  const at = facts.atRisk;
  const lost =
    at === null
      ? ""
      : at.count === 0 && !at.complete
        ? uiText("workspacesAtRiskMaybe")
        : at.count > 0
          ? uiText("workspacesAtRisk", { count: at.count })
          : "";
  const ahead =
    facts.ahead === null
      ? ""
      : facts.ahead === 0
        ? uiText("workspacesAheadNone")
        : uiText("workspacesAhead", { ahead: facts.ahead });
  return [layer, size, work, lost, ahead]
    .filter((part) => part !== "")
    .join(" · ");
}
