import { join } from "node:path";
import type {
  CodeReviewFindingStatus,
  CodeReviewReport,
  PluginActionContext,
  PluginActionResult,
} from "@yuki/client-contracts";
import { Refusal } from "../../wire";
import {
  diffAction,
  diffReportQuery,
  diffTarget,
  readReportSnapshot,
  MAX_REVIEW_FILES,
  type DiffTarget,
} from "../diff-reports";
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

    ctx.registerWireOp("codeReview", "get", diffReportQuery(store), {
      unordered: true,
    });
    ctx.registerWireOp(
      "codeReview",
      "run",
      async (args) => ({
        report: await this.runReview({
          ...diffTarget(args),
          path: args.optionalString("path"),
          agentId: args.optionalString("agentId"),
          force: args.optionalBoolean("force"),
        }),
      }),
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
    const { target, path } = diffAction(
      ctx.readWorkspace(),
      context,
      "/review",
    );
    const report = await this.runReview({
      ...target,
      path,
      agentId: context.agentId,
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

  async runReview({
    path,
    agentId,
    force,
    ...target
  }: DiffTarget & {
    path?: string | undefined;
    agentId?: string | undefined;
    force?: boolean | undefined;
  }): Promise<CodeReviewReport> {
    const ctx = this.#ctx;
    const store = this.#store;
    if (!ctx || !store) {
      throw new Refusal("plugin_disabled", "Code Review plugin is disabled.");
    }
    const { snapshot, diffs: workingDiffs } = await readReportSnapshot(
      ctx.readWorkspace(),
      target,
      path,
    );

    if (!force && !path) {
      const cached = store.findReport(
        snapshot.taskId,
        snapshot.directoryId,
        snapshot.baseRef,
        snapshot.headSha,
        true,
      );
      if (cached) return cached;
    }

    const diffs =
      workingDiffs ??
      (await snapshot.readDiffs(
        path === undefined
          ? snapshot.changes.slice(0, MAX_REVIEW_FILES)
          : snapshot.changes.filter((item) => item.path === path),
      ));
    const complete =
      path === undefined &&
      diffs.length === snapshot.changes.length &&
      (snapshot.committedSnapshot === undefined
        ? snapshot.status.truncated
        : snapshot.status.comparison?.committed?.truncated) === false &&
      diffs.every((diff) => !diff.truncated);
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
        complete,
        ...(path === undefined ? {} : { replaceFilePath: path }),
      });
    }

    const validFiles = new Set(diffs.map((d) => d.path));
    const { prompt, truncated } = buildCodeReviewPrompt({
      snapshot,
      diffs,
      docs,
      ...(path === undefined ? {} : { focusPath: path }),
    });

    const sessionResult = await ctx.reviewSession().runReadOnly({
      taskId: snapshot.taskId,
      ...(snapshot.projectId ? { projectId: snapshot.projectId } : {}),
      ...(agentId ? { preferredAgentId: agentId } : {}),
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
      complete: complete && (!parsedModel || !truncated),
      ...(path === undefined ? {} : { replaceFilePath: path }),
    });
  }
}
