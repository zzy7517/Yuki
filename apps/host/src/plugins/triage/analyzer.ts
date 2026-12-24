import type {
  BoardTaskView,
  TriageCandidate,
  WorkspaceComparison,
  WorkspaceView,
} from "@yuki/client-contracts";

const DAY_MS = 24 * 60 * 60 * 1000;
const SEVERE_BEHIND_THRESHOLD = 10;
const STALE_IDLE_DAYS = 14;
const DUPLICATE_SIMILARITY_THRESHOLD = 0.6;

function tokenizeTitle(title: string): Set<string> {
  const cleaned = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .trim();
  const tokens = new Set<string>();
  for (const part of cleaned.split(/\s+/u)) {
    if (!part) continue;
    // Split CJK runs into bigrams so Chinese titles compare accurately without a segmenter.
    if (/[\p{Script=Han}]/u.test(part)) {
      if (part.length === 1) tokens.add(part);
      else {
        for (let i = 0; i < part.length - 1; i += 1) {
          tokens.add(part.slice(i, i + 2));
        }
      }
    } else if (part.length >= 2) {
      tokens.add(part);
    }
  }
  return tokens;
}

function jaccardSimilarity(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const item of a) {
    if (b.has(item)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function isFinishedStatus(status: string): boolean {
  return status === "done" || status === "cancelled";
}

function uncommittedCount(workspace: WorkspaceView): number {
  const changes = workspace.facts?.changes;
  if (!changes) return 0;
  return changes.staged + changes.unstaged + changes.untracked;
}

export interface TriageComparisonFact {
  readonly taskId: string;
  readonly comparison: WorkspaceComparison;
  readonly uncommitted: number;
}

/**
 * Pure read-only triage analyzer combining board tasks, cleanup workspace facts, and optional
 * live comparison readings. Never mutates tasks or deletes worktrees; returns candidate advice only.
 */
export function analyzeTriageCandidates(input: {
  tasks: readonly BoardTaskView[];
  workspaces: readonly WorkspaceView[];
  comparisons?: ReadonlyMap<string, TriageComparisonFact>;
  projectId?: string | null;
  now?: number;
}): { scannedTasks: number; summary: string; candidates: TriageCandidate[] } {
  const now = input.now ?? Date.now();
  const scopedTasks = input.tasks.filter(
    (task) =>
      !task.archivedAt &&
      (input.projectId == null || task.projectId === input.projectId),
  );
  const activeTasks = scopedTasks.filter((t) => !isFinishedStatus(t.status));
  const candidates: TriageCandidate[] = [];
  const seenKey = new Set<string>();
  const addCandidate = (candidate: TriageCandidate): void => {
    const key = `${candidate.kind}:${candidate.taskId}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    candidates.push(candidate);
  };

  // 1. Duplicate candidates among active tasks within the same project.
  const tokenCache = new Map<string, Set<string>>();
  for (const task of activeTasks) {
    tokenCache.set(task.id, tokenizeTitle(task.title));
  }
  for (let i = 0; i < activeTasks.length; i += 1) {
    const left = activeTasks[i]!;
    const leftTokens = tokenCache.get(left.id)!;
    for (let j = i + 1; j < activeTasks.length; j += 1) {
      const right = activeTasks[j]!;
      if (left.projectId !== right.projectId) continue;
      const rightTokens = tokenCache.get(right.id)!;
      const sim = jaccardSimilarity(leftTokens, rightTokens);
      if (sim >= DUPLICATE_SIMILARITY_THRESHOLD) {
        // Flag the older/lower-priority task as duplicate candidate relative to the newer one.
        const older = left.updatedAt <= right.updatedAt ? left : right;
        const newer = older === left ? right : left;
        addCandidate({
          id: `dup:${older.id}:${newer.id}`,
          kind: "duplicate",
          taskId: older.id,
          taskNumber: older.number,
          taskTitle: older.title,
          taskStatus: older.status,
          projectId: older.projectId ?? null,
          relatedTaskNumber: newer.number,
          reason: `High title overlap (${String(Math.round(sim * 100))}%) with active task #${String(newer.number)} "${newer.title}" in the same project.`,
          suggestion: `Confirm whether #${String(older.number)} is superseded by #${String(newer.number)} before closing or consolidating manually.`,
        });
      }
    }
  }

  // Index cleanup workspace facts by taskId.
  const workspacesByTask = new Map<string, WorkspaceView[]>();
  for (const ws of input.workspaces) {
    if (!ws.taskId) continue;
    const list = workspacesByTask.get(ws.taskId);
    if (list) list.push(ws);
    else workspacesByTask.set(ws.taskId, [ws]);
  }

  // 2. Superseded / cleanup candidates & 3. Baseline drift candidates.
  for (const task of scopedTasks) {
    const taskWorkspaces = workspacesByTask.get(task.id) ?? [];
    const liveComparison = input.comparisons?.get(task.id);
    const idleDays = Math.max(0, Math.floor((now - task.updatedAt) / DAY_MS));

    // Check cleanup facts first.
    for (const ws of taskWorkspaces) {
      const uncommitted = uncommittedCount(ws);
      const ahead = ws.facts?.ahead ?? null;
      const verdictReason =
        ws.verdict === null
          ? "clean"
          : ws.verdict.action === "remove"
            ? ws.verdict.rule
            : ws.verdict.cause;
      if (
        ws.verdict?.action === "remove" ||
        (isFinishedStatus(task.status) &&
          ws.facts?.state === "present" &&
          uncommitted === 0 &&
          ahead === 0)
      ) {
        addCandidate({
          id: `cleanup:${task.id}:${ws.key}`,
          kind: "superseded",
          taskId: task.id,
          taskNumber: task.number,
          taskTitle: task.title,
          taskStatus: task.status,
          projectId: task.projectId ?? null,
          reason: `Worktree is clean with 0 unmerged commits (${verdictReason}); safe cleanup candidate.`,
          suggestion:
            "Review and remove the worktree manually from Settings › Workspaces when ready.",
          metrics: {
            ...(ahead !== null ? { ahead } : {}),
            uncommitted,
            idleDays,
          },
        });
      } else if (
        !isFinishedStatus(task.status) &&
        task.status === "in_review" &&
        ws.facts?.state === "present" &&
        ahead === 0 &&
        uncommitted === 0
      ) {
        addCandidate({
          id: `superseded-review:${task.id}`,
          kind: "superseded",
          taskId: task.id,
          taskNumber: task.number,
          taskTitle: task.title,
          taskStatus: task.status,
          projectId: task.projectId ?? null,
          reason:
            "Task is still in review, but its branch has 0 commits ahead of base and no uncommitted changes (already merged or superseded).",
          suggestion:
            "Verify whether changes already landed on base, then mark done or close manually.",
          metrics: { ahead: 0, uncommitted: 0, idleDays },
        });
      }
    }

    // Check live workspace-comparison facts (merged/same/equivalent or behind/crossed ancestry).
    if (!isFinishedStatus(task.status) && liveComparison) {
      const cmp = liveComparison.comparison;
      const ahead = cmp.ahead;
      const behind = cmp.behind;
      const alreadyCovered =
        cmp.state === "merged" ||
        cmp.state === "same" ||
        cmp.state === "equivalent" ||
        (ahead === 0 && (task.status === "in_review" || (behind ?? 0) > 0));
      if (alreadyCovered && liveComparison.uncommitted === 0) {
        addCandidate({
          id: `superseded-cmp:${task.id}`,
          kind: "superseded",
          taskId: task.id,
          taskNumber: task.number,
          taskTitle: task.title,
          taskStatus: task.status,
          projectId: task.projectId ?? null,
          reason: `Branch (${cmp.state}) has 0 unmerged commits ahead of ${cmp.target ?? "base"} and 0 uncommitted changes.`,
          suggestion:
            "Verify if already covered by base and close or archive manually.",
          metrics: {
            ...(ahead !== undefined ? { ahead } : {}),
            ...(behind !== undefined ? { behind } : {}),
            uncommitted: liveComparison.uncommitted,
            idleDays,
          },
        });
      }
      if (behind !== undefined && behind >= SEVERE_BEHIND_THRESHOLD) {
        addCandidate({
          id: `drifted-behind:${task.id}`,
          kind: "drifted",
          taskId: task.id,
          taskNumber: task.number,
          taskTitle: task.title,
          taskStatus: task.status,
          projectId: task.projectId ?? null,
          reason: `Branch is ${String(behind)} commits behind ${cmp.target ?? "base"} (severe baseline drift).`,
          suggestion:
            "Rebase/sync with base or close if the branch is obsolete.",
          metrics: {
            ...(ahead !== undefined ? { ahead } : {}),
            behind,
            uncommitted: liveComparison.uncommitted,
            idleDays,
          },
        });
      } else if (cmp.state === "error" && cmp.cause === "crossed") {
        addCandidate({
          id: `drifted-crossed:${task.id}`,
          kind: "drifted",
          taskId: task.id,
          taskNumber: task.number,
          taskTitle: task.title,
          taskStatus: task.status,
          projectId: task.projectId ?? null,
          reason:
            "Branch shares multiple merge bases with target (crossed history); baseline drift needs manual inspection.",
          suggestion:
            "Inspect branch history and rebase or start a fresh branch if needed.",
          metrics: { idleDays },
        });
      }
    }

    // Stale idle active task without running execution.
    if (
      !isFinishedStatus(task.status) &&
      task.runStatus !== "running" &&
      task.runStatus !== "starting" &&
      idleDays >= STALE_IDLE_DAYS
    ) {
      addCandidate({
        id: `drifted-idle:${task.id}`,
        kind: "drifted",
        taskId: task.id,
        taskNumber: task.number,
        taskTitle: task.title,
        taskStatus: task.status,
        projectId: task.projectId ?? null,
        reason: `Task has been inactive for ${String(idleDays)} day(s) in "${task.status}" status.`,
        suggestion:
          "Check if this task is still relevant, or archive/cancel manually.",
        metrics: { idleDays },
      });
    }
  }

  const summary =
    candidates.length === 0
      ? `Scanned ${String(scopedTasks.length)} task(s); no duplicate, superseded, or severely drifted candidates found.`
      : `Scanned ${String(scopedTasks.length)} task(s) and flagged ${String(candidates.length)} read-only cleanup/triage candidate(s).`;

  return { scannedTasks: scopedTasks.length, summary, candidates };
}
