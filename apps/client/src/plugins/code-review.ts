import {
  executorOf,
  parseComparisonSnapshot,
  type BoardTaskDetail,
  type CodeReviewFinding,
  type CodeReviewReport,
  type ConversationInfo,
  type ConversationResults,
  type MemberView,
  type WorkspaceDiffView,
  type WorkspaceStatusView,
  type WorkspaceTarget,
} from "@yuki/client-contracts";
import { signal } from "nsh";
import { showToast } from "../components/toast";
import { uiText } from "../i18n";
import {
  annotationBlockedText,
  annotationSendErrorText,
  resolveTaskAnnotationAccess,
  type TaskAnnotationAccess,
} from "../pages/chat/workspace-annotation";
import { hostIdentity } from "../services/host-storage-key";
import { problemText } from "../services/problem-text";
import {
  CODE_REVIEW_ACTION_ID,
  cachedReviewReport,
  isPluginActionActive,
  matchesReviewSnapshot,
  rememberReviewReport,
  type ClientHost,
} from "./triggers";

export function isCodeReviewEnabled(host: ClientHost): boolean {
  return isPluginActionActive(host, CODE_REVIEW_ACTION_ID);
}

export type FinishingTouchKind =
  | "fix_selected"
  | "add_tests"
  | "sync_conflicts"
  | "simplify";

/** Shared checked finding keys (`${hostId}\0${findingId}`) isolated per host. */
const selectedKeys = signal<ReadonlySet<string>>(new Set());

function hostKey(host: ClientHost): string {
  return hostIdentity(host.address()) ?? "default";
}

function selectionKey(host: ClientHost, findingId: string): string {
  return `${hostKey(host)}\0${findingId}`;
}

export function isReviewFindingSelected(
  host: ClientHost,
  findingId: string,
): boolean {
  return selectedKeys().has(selectionKey(host, findingId));
}

export function toggleReviewFindingSelected(
  host: ClientHost,
  findingId: string,
): void {
  const key = selectionKey(host, findingId);
  selectedKeys.update((prev) => {
    const next = new Set(prev);
    if (next.has(key)) {
      next.delete(key);
    } else {
      next.add(key);
    }
    return next;
  });
}

export function clearSelectedReviewFindings(
  host: ClientHost,
  ids?: readonly string[],
): void {
  const prefix = `${hostKey(host)}\0`;
  if (!ids) {
    selectedKeys.update((prev) => {
      const next = new Set<string>();
      for (const k of prev) {
        if (!k.startsWith(prefix)) {
          next.add(k);
        }
      }
      return next;
    });
    return;
  }
  selectedKeys.update((prev) => {
    const next = new Set(prev);
    for (const id of ids) {
      next.delete(selectionKey(host, id));
    }
    return next;
  });
}

export function taskIdOfTarget(
  target: WorkspaceTarget | undefined,
): string | undefined {
  return target && "taskId" in target ? target.taskId : undefined;
}

export function directoryIdOfTarget(
  target: WorkspaceTarget | undefined,
): string | undefined {
  return target && "directoryId" in target ? target.directoryId : undefined;
}

/** Resolve whether the given task's Worker can currently receive controlled messages. */
export function resolveReviewTaskAccess(
  host: ClientHost,
  taskId: string,
): TaskAnnotationAccess {
  const detail = host.section<BoardTaskDetail>(`tasks.${taskId}`, "task");
  const board = host.tasks().find((t) => t.id === taskId);
  const task = detail ?? board;
  const execId = task ? executorOf(task) : null;
  const executor =
    execId !== null && execId !== "" ? host.agentDisplay(execId) : undefined;
  const execChatId = detail?.executionConversationId;
  const chatInfo =
    execChatId !== undefined && execChatId !== ""
      ? host.section<ConversationInfo | null>(
          `conversations.${execChatId}`,
          "info",
        )
      : undefined;
  const members =
    execChatId !== undefined && execChatId !== ""
      ? host.section<MemberView[]>(`conversations.${execChatId}`, "members")
      : undefined;
  return resolveTaskAnnotationAccess({
    task: task
      ? {
          id: task.id,
          status: task.status,
          archivedAt: task.archivedAt,
          executionConversationId: execChatId,
          hasChildren: Boolean(task.subtasks?.total),
          runsWithChildren: task.runsWithChildren,
        }
      : undefined,
    executor:
      execId !== null && execId !== "" && executor
        ? { id: execId, name: executor.name }
        : undefined,
    conversationArchived: chatInfo?.archived === true,
    members,
    connected: host.state().status === "open",
  });
}

/** Fetch persisted review findings for a task when `yuki.code-review` is enabled. */
export async function loadTaskReviewReport(
  host: ClientHost,
  taskId: string,
  directoryId?: string,
): Promise<CodeReviewReport | null> {
  if (!isCodeReviewEnabled(host)) {
    return null;
  }
  try {
    const reply = await host.call<{ report: CodeReviewReport | null }>(
      "codeReview",
      "get",
      {
        taskId,
        ...(directoryId !== undefined && directoryId !== ""
          ? { directoryId }
          : {}),
      },
    );
    if (reply.report) {
      rememberReviewReport(host, reply.report);
      return reply.report;
    }
    return null;
  } catch {
    return null;
  }
}

/** Dismiss a persisted review finding via `codeReview.setFindingStatus`. */
export async function dismissReviewFinding(
  host: ClientHost,
  report: CodeReviewReport,
  findingId: string,
): Promise<void> {
  try {
    await host.call("codeReview", "setFindingStatus", {
      findingId,
      status: "dismissed",
    });
    clearSelectedReviewFindings(host, [findingId]);
    rememberReviewReport(host, {
      ...report,
      findings: report.findings.map((f) =>
        f.id === findingId ? { ...f, status: "dismissed" } : f,
      ),
    });
  } catch (error) {
    showToast({
      title: uiText("pluginActionFailed"),
      body: problemText(error),
      tone: "red",
    });
  }
}

/** Check whether a finding's target line still exists in the live diff hunks. */
export function diffContainsFindingLine(
  diff: WorkspaceDiffView,
  finding: Pick<CodeReviewFinding, "lineStart" | "side">,
): boolean {
  if (diff.binary) {
    return false;
  }
  for (const hunk of diff.hunks) {
    let oldLine = hunk.oldStart;
    let newLine = hunk.newStart;
    for (const line of hunk.lines) {
      if (finding.side === "old") {
        if (line.kind !== "add" && oldLine === finding.lineStart) {
          return true;
        }
      } else if (line.kind !== "del" && newLine === finding.lineStart) {
        return true;
      }
      if (line.kind !== "add") {
        oldLine += 1;
      }
      if (line.kind !== "del") {
        newLine += 1;
      }
    }
  }
  return false;
}

/** Verify both HEAD/base commit freshness and live file-level diff freshness before sending. */
export function isReviewBaselineFresh(
  report: Pick<CodeReviewReport, "baseRef" | "headSha">,
  fresh: WorkspaceStatusView,
  findings: readonly CodeReviewFinding[],
): { fresh: boolean; committedSnapshot?: string } {
  const isWorkingReview = report.headSha.includes("+wt:");
  const reportHeadBase = report.headSha.split("+wt:")[0] ?? "";
  const committedInfo = fresh.comparison?.committed;
  if (
    report.headSha.includes("+base:") &&
    !matchesReviewSnapshot(report, committedInfo?.snapshot ?? null)
  ) {
    return { fresh: false };
  }
  const parsedFresh = parseComparisonSnapshot(committedInfo?.snapshot);
  const freshHead = parsedFresh?.head;

  if (
    reportHeadBase !== "" &&
    reportHeadBase !== "HEAD" &&
    freshHead !== undefined &&
    freshHead !== "" &&
    reportHeadBase !== freshHead &&
    !reportHeadBase.startsWith(freshHead) &&
    !freshHead.startsWith(reportHeadBase)
  ) {
    return { fresh: false };
  }

  if (isWorkingReview) {
    const workingPaths = new Set(fresh.changes.map((c) => c.path));
    for (const f of findings) {
      if (!workingPaths.has(f.filePath)) {
        return { fresh: false };
      }
    }
    return { fresh: true };
  }

  if (
    fresh.comparison?.target !== undefined &&
    fresh.comparison.target !== null &&
    fresh.comparison.target !== "" &&
    report.baseRef !== "HEAD" &&
    fresh.comparison.target !== report.baseRef
  ) {
    return { fresh: false };
  }
  const committedPaths = new Set(
    (committedInfo?.changes ?? []).map((c) => c.path),
  );
  for (const f of findings) {
    if (committedPaths.size > 0 && !committedPaths.has(f.filePath)) {
      return { fresh: false };
    }
  }
  return {
    fresh: true,
    ...(committedInfo?.snapshot !== undefined && committedInfo.snapshot !== ""
      ? { committedSnapshot: committedInfo.snapshot }
      : {}),
  };
}

function formatReviewFindingsMessage(
  report: CodeReviewReport,
  findings: readonly CodeReviewFinding[],
): string {
  const header = `Please address the following ${String(findings.length)} code review finding(s) on \`${report.baseRef}..${report.headSha.slice(0, 12)}\`:`;
  const items = findings.map((f, index) => {
    const loc =
      f.lineEnd > f.lineStart
        ? `${f.filePath}:L${String(f.lineStart)}-L${String(f.lineEnd)}`
        : `${f.filePath}:L${String(f.lineStart)}`;
    const lines = [
      `${String(index + 1)}. [${f.severity.toUpperCase()}] \`${loc}\` — ${f.title}`,
      `   - Issue: ${f.body}`,
      ...(f.suggestion !== undefined && f.suggestion !== ""
        ? [`   - Suggested fix: ${f.suggestion}`]
        : []),
      ...(f.ruleRef !== undefined && f.ruleRef !== ""
        ? [`   - Standard: ${f.ruleRef}`]
        : []),
    ];
    return lines.join("\n");
  });
  return `${header}\n\n${items.join("\n\n")}`;
}

/**
 * Send checked review findings to the task Worker via `conversations.send`,
 * verifying BOTH HEAD/comparison status AND per-file live diff hunks first.
 */
export async function sendSelectedReviewFindings(
  host: ClientHost,
  input: {
    taskId: string;
    target: WorkspaceTarget;
    report: CodeReviewReport;
    findings: readonly CodeReviewFinding[];
    delivery?: "steer" | "queue";
  },
): Promise<boolean> {
  if (input.findings.length === 0) {
    return false;
  }
  const access = resolveReviewTaskAccess(host, input.taskId);
  if (!access.writable) {
    showToast({
      title: annotationBlockedText(access.reason),
      tone: "warning",
    });
    return false;
  }
  try {
    const fresh = await host.call("taskWorkspace", "status", input.target);
    const baseline = isReviewBaselineFresh(input.report, fresh, input.findings);
    if (!baseline.fresh) {
      showToast({
        title: uiText("reviewStaleError"),
        tone: "warning",
      });
      return false;
    }

    // Re-read each affected file's live diff to verify target lines still exist in the current diff.
    const byFile = new Map<string, CodeReviewFinding[]>();
    for (const f of input.findings) {
      const list = byFile.get(f.filePath);
      if (list) {
        list.push(f);
      } else {
        byFile.set(f.filePath, [f]);
      }
    }
    for (const [filePath, fileFindings] of byFile.entries()) {
      const liveDiff = await host.call("taskWorkspace", "diff", {
        ...input.target,
        path: filePath,
        ...(baseline.committedSnapshot !== undefined &&
        baseline.committedSnapshot !== ""
          ? { committed: baseline.committedSnapshot }
          : {}),
      });
      if (liveDiff.hunks.length > 0) {
        for (const finding of fileFindings) {
          if (
            finding.lineStart > 1 &&
            !diffContainsFindingLine(liveDiff, finding)
          ) {
            showToast({
              title: uiText("reviewStaleError"),
              tone: "warning",
            });
            return false;
          }
        }
      }
    }

    const text = formatReviewFindingsMessage(input.report, input.findings);
    await host.call<ConversationResults["send"]>("conversations", "send", {
      conversationId: access.conversationId,
      expectedAgentId: access.executorId,
      clientId: crypto.randomUUID(),
      text,
      mode: access.workerBusy && input.delivery === "queue" ? "queue" : "steer",
    });

    const appliedIds = input.findings.map((f) => f.id);
    clearSelectedReviewFindings(host, appliedIds);
    for (const id of appliedIds) {
      await host
        .call("codeReview", "setFindingStatus", {
          findingId: id,
          status: "applied",
        })
        .catch(() => undefined);
    }
    const cached = cachedReviewReport(
      host,
      input.taskId,
      input.report.directoryId,
      baseline.committedSnapshot ?? null,
    );
    const latest = cached?.id === input.report.id ? cached : input.report;
    rememberReviewReport(host, {
      ...latest,
      findings: latest.findings.map((f) =>
        appliedIds.includes(f.id) ? { ...f, status: "applied" } : f,
      ),
    });
    showToast({
      title: uiText("reviewSentToast", {
        count: input.findings.length,
        name: access.executorName,
      }),
    });
    return true;
  } catch (error) {
    showToast({
      title: uiText("pluginActionFailed"),
      body: annotationSendErrorText(error, host.names),
      tone: "red",
    });
    return false;
  }
}

/**
 * Send a controlled Finishing Touches prompt to the task Worker via `conversations.send`.
 * Never mutates files or merges branches directly.
 */
export async function sendFinishingTouch(
  host: ClientHost,
  input: {
    taskId: string;
    target: WorkspaceTarget;
    kind: FinishingTouchKind;
    report?: CodeReviewReport | undefined;
  },
): Promise<boolean> {
  if (input.kind === "fix_selected") {
    const dirId = directoryIdOfTarget(input.target);
    const report =
      input.report ?? cachedReviewReport(host, input.taskId, dirId);
    if (!report) {
      return false;
    }
    const findings = report.findings.filter(
      (f) => f.status === "open" && isReviewFindingSelected(host, f.id),
    );
    return sendSelectedReviewFindings(host, {
      taskId: input.taskId,
      target: input.target,
      report,
      findings,
    });
  }

  const access = resolveReviewTaskAccess(host, input.taskId);
  if (!access.writable) {
    showToast({
      title: annotationBlockedText(access.reason),
      tone: "warning",
    });
    return false;
  }

  const promptByKind: Record<
    Exclude<FinishingTouchKind, "fix_selected">,
    string
  > = {
    add_tests:
      "Please add or update deterministic unit tests covering the behavioral changes in this task's diff, verify they fail if the fix is reverted, and run the relevant test suite.",
    sync_conflicts:
      "Please check the comparison base branch, safely sync/rebase this task branch if behind, resolve any merge conflicts cleanly without dropping intentional changes, and re-verify tests.",
    simplify:
      "Please review your diff against the repository's AGENTS.md, docs/code-standards.md, and LESSONS.md, simplify unnecessary complexity, remove dead code/debug logs, and ensure checks pass.",
  };

  try {
    await host.call<ConversationResults["send"]>("conversations", "send", {
      conversationId: access.conversationId,
      expectedAgentId: access.executorId,
      clientId: crypto.randomUUID(),
      text: promptByKind[input.kind],
      mode: access.workerBusy ? "queue" : "steer",
    });
    showToast({
      title: uiText("finishingSentToast", { name: access.executorName }),
    });
    return true;
  } catch (error) {
    showToast({
      title: uiText("pluginActionFailed"),
      body: annotationSendErrorText(error, host.names),
      tone: "red",
    });
    return false;
  }
}
