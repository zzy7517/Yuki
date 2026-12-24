import {
  executorOf,
  parseComparisonSnapshot,
  type BoardTaskDetail,
  type CodeReviewFinding,
  type CodeReviewReport,
  type ConversationInfo,
  type ConversationResults,
  type MemberView,
  type WorkspaceTarget,
} from "@yuki/client-contracts";
import { signal } from "nsh";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import {
  cachedReviewReport,
  isPluginActionActive,
  rememberReviewReport,
  type ClientHost,
} from "../../services/plugin-triggers";
import { problemText } from "../../services/problem-text";
import {
  annotationBlockedText,
  annotationSendErrorText,
  resolveTaskAnnotationAccess,
  type TaskAnnotationAccess,
} from "./workspace-annotation";

export type FinishingTouchKind =
  | "fix_selected"
  | "add_tests"
  | "sync_conflicts"
  | "simplify";

/** Shared checked finding IDs across single-file Diff and "View all" Finishing Touches. */
export const selectedReviewFindingIds = signal<ReadonlySet<string>>(new Set());

export function toggleReviewFindingSelected(id: string): void {
  selectedReviewFindingIds.update((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
}

export function clearSelectedReviewFindings(ids?: readonly string[]): void {
  if (!ids) {
    selectedReviewFindingIds.set(new Set());
    return;
  }
  selectedReviewFindingIds.update((prev) => {
    const next = new Set(prev);
    for (const id of ids) next.delete(id);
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
  const executor = execId ? host.agentDisplay(execId) : undefined;
  const execChatId = detail?.executionConversationId;
  const chatInfo = execChatId
    ? host.section<ConversationInfo | null>(
        `conversations.${execChatId}`,
        "info",
      )
    : undefined;
  const members = execChatId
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
      execId && executor ? { id: execId, name: executor.name } : undefined,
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
  if (!isPluginActionActive(host, "yuki.code-review:run")) return null;
  try {
    const reply = await host.call<{ report: CodeReviewReport | null }>(
      "codeReview",
      "get",
      {
        taskId,
        ...(directoryId ? { directoryId } : {}),
      },
    );
    if (reply.report) {
      rememberReviewReport(reply.report);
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
    clearSelectedReviewFindings([findingId]);
    rememberReviewReport({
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
      ...(f.suggestion ? [`   - Suggested fix: ${f.suggestion}`] : []),
      ...(f.ruleRef ? [`   - Standard: ${f.ruleRef}`] : []),
    ];
    return lines.join("\n");
  });
  return `${header}\n\n${items.join("\n\n")}`;
}

/**
 * Send checked review findings to the task Worker via `conversations.send`,
 * verifying HEAD/Diff freshness first just like line annotations.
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
  if (input.findings.length === 0) return false;
  const access = resolveReviewTaskAccess(host, input.taskId);
  if (!access.writable) {
    showToast({
      title: annotationBlockedText(access.reason),
      tone: "warning",
    });
    return false;
  }
  try {
    // Re-read workspace status to verify HEAD has not drifted since the review was generated.
    const fresh = await host.call("taskWorkspace", "status", input.target);
    const parsedFresh = parseComparisonSnapshot(
      fresh.comparison?.committed?.snapshot,
    );
    const reportHeadBase = input.report.headSha.split("+wt:")[0] ?? "";
    const freshHead = parsedFresh?.head ?? fresh.branch ?? "HEAD";
    if (
      reportHeadBase !== "" &&
      freshHead !== "" &&
      reportHeadBase !== freshHead &&
      !input.report.headSha.startsWith(freshHead)
    ) {
      showToast({
        title: uiText("reviewStaleError"),
        tone: "warning",
      });
      return false;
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
    clearSelectedReviewFindings(appliedIds);
    for (const id of appliedIds) {
      await host
        .call("codeReview", "setFindingStatus", {
          findingId: id,
          status: "applied",
        })
        .catch(() => undefined);
    }
    const latest = cachedReviewReport(input.taskId) ?? input.report;
    rememberReviewReport({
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
  },
): Promise<boolean> {
  if (input.kind === "fix_selected") {
    const report = cachedReviewReport(input.taskId);
    if (!report) return false;
    const chosen = selectedReviewFindingIds();
    const findings = report.findings.filter(
      (f) => f.status === "open" && chosen.has(f.id),
    );
    return await sendSelectedReviewFindings(host, {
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
