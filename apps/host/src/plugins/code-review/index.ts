import { join } from "node:path";
import type {
  CodeReviewFindingStatus,
  CodeReviewReport,
  PluginActionContext,
  PluginActionResult,
  WorkspaceDiffView,
} from "@yuki/client-contracts";
import { Refusal } from "../../wire";
import type { HostPlugin, HostPluginContext } from "../types";
import {
  buildCodeReviewPrompt,
  parseModelReviewOutput,
  staticAnalyzeDiffs,
} from "./analyzer";
import {
  CODE_REVIEW_ACTION_ID,
  CODE_REVIEW_MANIFEST,
  CODE_REVIEW_PLUGIN_ID,
} from "./manifest";
import { CodeReviewStore } from "./store";

export {
  CODE_REVIEW_ACTION_ID,
  CODE_REVIEW_MANIFEST,
  CODE_REVIEW_PLUGIN_ID,
} from "./manifest";
export { CodeReviewStore } from "./store";

const MAX_REVIEW_FILES = 32;

function isValidFindingStatus(value: string): value is CodeReviewFindingStatus {
  return value === "open" || value === "dismissed" || value === "applied";
}

/**
 * Built-in `yuki.code-review` host plugin:
 * - Strictly read-only second-perspective review (never mutates workspace or pollutes Worker context).
 * - Automatically reads `AGENTS.md`, `docs/code-standards.md`, and `LESSONS.md`.
 * - Persists structured findings per `(taskId, directoryId, baseRef, headSha)` in its own SQLite DB.
 */
export class CodeReviewPlugin implements HostPlugin {
  readonly manifest = CODE_REVIEW_MANIFEST;
  #store: CodeReviewStore | undefined;
  #ctx: HostPluginContext | undefined;

  get id(): string {
    return CODE_REVIEW_PLUGIN_ID;
  }

  /** Never start a review or open a disabled plugin's database for a PR. */
  latestSummary(taskId: string, directoryId: string): string | undefined {
    const report = this.#store?.latestReport(taskId, directoryId);
    return report
      ? `Previous review (${report.baseRef}, ${report.headSha}): ${report.summary}`
      : undefined;
  }

  activate(ctx: HostPluginContext): void {
    const store = new CodeReviewStore(
      join(ctx.dataDir, "plugins", "code-review.db"),
    );
    this.#store = store;
    this.#ctx = ctx;
    ctx.track(() => {
      store.close();
      if (this.#store === store) this.#store = undefined;
      if (this.#ctx === ctx) this.#ctx = undefined;
    });

    ctx.onDomainEvent((event) => {
      if (
        event.kind === "task:status_changed" &&
        event.status === "in_review"
      ) {
        // Lightweight passive observation; review runs on-demand to avoid unrequested spend.
        void event.taskId;
      }
    });

    ctx.registerWireOp(
      "codeReview",
      "get",
      (args) => {
        const taskId = args.string("taskId");
        const directoryId = args.optionalString("directoryId");
        const baseRef = args.optionalString("baseRef");
        const headSha = args.optionalString("headSha");
        const report =
          directoryId && baseRef && headSha
            ? store.findReport(taskId, directoryId, baseRef, headSha)
            : store.latestReport(taskId, directoryId);
        return { report };
      },
      { unordered: true },
    );

    ctx.registerWireOp(
      "codeReview",
      "run",
      async (args) => {
        const report = await this.runReview({
          taskId: args.string("taskId"),
          ...(args.optionalString("directoryId") === undefined
            ? {}
            : { directoryId: args.optionalString("directoryId")! }),
          ...(args.optionalString("committed") === undefined
            ? {}
            : { committed: args.optionalString("committed")! }),
          ...(args.optionalString("path") === undefined
            ? {}
            : { path: args.optionalString("path")! }),
          ...(args.optionalString("agentId") === undefined
            ? {}
            : { agentId: args.optionalString("agentId")! }),
          ...(args.optionalBoolean("force") === undefined
            ? {}
            : { force: args.optionalBoolean("force")! }),
        });
        return { report };
      },
      { unordered: true },
    );

    ctx.registerWireOp("codeReview", "setFindingStatus", (args) => {
      const findingId = args.string("findingId");
      const status = args.string("status");
      if (!isValidFindingStatus(status)) {
        throw new Refusal(
          "bad_status",
          `Finding status must be open, dismissed, or applied, got ${status}`,
        );
      }
      const finding = store.setFindingStatus(findingId, status);
      if (!finding) {
        throw new Refusal(
          "unknown_finding",
          `Unknown review finding: ${findingId}`,
        );
      }
      return { finding };
    });

    ctx.registerAction({
      id: CODE_REVIEW_ACTION_ID,
      label: "Code Review",
      labelKey: "pluginActionCodeReview",
      description:
        "Run an independent read-only second-perspective review of this task's diff",
      icon: "search",
      slots: ["task.review_banner", "changes.toolbar", "diff.toolbar"],
      slash: "review",
      slashHint: "[--force] [path]",
      palette: true,
      compact: true,
      scopes: ["task", "workspace", "diff"],
      run: (context) => this.#runAction(context),
    });
  }

  deactivate(): void {
    this.#store?.close();
    this.#store = undefined;
    this.#ctx = undefined;
  }

  async #runAction(context: PluginActionContext): Promise<PluginActionResult> {
    const ctx = this.#ctx;
    if (!ctx) {
      throw new Refusal("plugin_disabled", "Code Review plugin is disabled.");
    }
    const workspace = ctx.readWorkspace();
    const taskId = workspace.resolveTaskId({
      ...(context.taskId === undefined ? {} : { taskId: context.taskId }),
      ...(context.conversationId === undefined
        ? {}
        : { conversationId: context.conversationId }),
    });
    if (!taskId) {
      throw new Refusal(
        "task_required",
        "Open a task or task workspace before running /review.",
      );
    }
    const rawArgs = context.args?.trim() ?? "";
    const force =
      context.force === true || /(?:^|\s)--force(?:\s|$)/u.test(rawArgs);
    const cleanedPath = rawArgs.replace(/(?:^|\s)--force(?=\s|$)/gu, "").trim();
    const focusPath =
      context.path ?? (cleanedPath !== "" ? cleanedPath : undefined);
    const report = await this.runReview({
      taskId,
      ...(context.directoryId === undefined
        ? {}
        : { directoryId: context.directoryId }),
      ...(context.committed === undefined
        ? {}
        : { committed: context.committed }),
      ...(focusPath === undefined ? {} : { path: focusPath }),
      ...(context.agentId === undefined ? {} : { agentId: context.agentId }),
      force,
    });
    return {
      ok: true,
      kind: "diff_annotations",
      title: `Code Review · #${String(report.findings.length)}`,
      summary: report.summary,
      data: report,
      uiHint: "show_review",
    };
  }

  async runReview(input: {
    taskId: string;
    directoryId?: string;
    committed?: string;
    path?: string;
    agentId?: string;
    force?: boolean;
  }): Promise<CodeReviewReport> {
    const ctx = this.#ctx;
    const store = this.#store;
    if (!ctx || !store) {
      throw new Refusal("plugin_disabled", "Code Review plugin is disabled.");
    }
    const snapshot = await ctx.readWorkspace().readSnapshot({
      taskId: input.taskId,
      ...(input.directoryId === undefined
        ? {}
        : { directoryId: input.directoryId }),
      ...(input.committed === undefined ? {} : { committed: input.committed }),
    });

    if (!input.force && !input.path) {
      const cached = store.findReport(
        snapshot.taskId,
        snapshot.directoryId,
        snapshot.baseRef,
        snapshot.headSha,
      );
      if (cached) return cached;
    }

    const targets = input.path
      ? snapshot.changes.filter((item) => item.path === input.path)
      : snapshot.changes.slice(0, MAX_REVIEW_FILES);

    const diffs: WorkspaceDiffView[] = [];
    for (const item of targets) {
      try {
        diffs.push(await snapshot.readDiff(item.path, item.from));
      } catch (error) {
        ctx.warn(
          `skipped diff ${item.path}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    const docs = await snapshot.readProjectDocs();
    const standardsUsed = docs.map((d) => d.path);

    if (diffs.length === 0) {
      return store.saveReport({
        taskId: snapshot.taskId,
        directoryId: snapshot.directoryId,
        baseRef: snapshot.baseRef,
        headSha: snapshot.headSha,
        reviewerLabel: "Static analyzer",
        reviewerModel: null,
        summary: "No changed files to review in the current workspace diff.",
        standardsUsed,
        findings: [],
        ...(input.path === undefined ? {} : { replaceFilePath: input.path }),
      });
    }

    const validFiles = new Set(diffs.map((d) => d.path));
    const prompt = buildCodeReviewPrompt({
      snapshot,
      diffs,
      docs,
      ...(input.path === undefined ? {} : { focusPath: input.path }),
    });

    const sessionResult = await ctx.reviewSession().runReadOnly({
      taskId: snapshot.taskId,
      ...(snapshot.projectId ? { projectId: snapshot.projectId } : {}),
      ...(input.agentId ? { preferredAgentId: input.agentId } : {}),
      ...(snapshot.executorAgentId
        ? { excludeAgentId: snapshot.executorAgentId }
        : {}),
      prompt,
      name: `Code review #${String(snapshot.taskNumber)}`,
    });

    const parsedModel =
      sessionResult.available && sessionResult.text
        ? parseModelReviewOutput(sessionResult.text, validFiles)
        : null;

    const evaluated = parsedModel ?? staticAnalyzeDiffs(diffs, docs);
    const reviewerLabel = parsedModel
      ? sessionResult.reviewerLabel
      : "Static analyzer";
    const reviewerModel = parsedModel ? sessionResult.reviewerModel : null;

    return store.saveReport({
      taskId: snapshot.taskId,
      directoryId: snapshot.directoryId,
      baseRef: snapshot.baseRef,
      headSha: snapshot.headSha,
      reviewerLabel,
      reviewerModel,
      summary: evaluated.summary,
      standardsUsed,
      findings: evaluated.findings,
      ...(input.path === undefined ? {} : { replaceFilePath: input.path }),
    });
  }
}
