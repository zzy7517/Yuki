import { join } from "node:path";
import type {
  CodeReviewFindingStatus,
  CodeReviewReport,
  PluginActionContext,
  PluginActionResult,
} from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";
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

type ReviewInput = DiffTarget & {
  path?: string | undefined;
  agentId?: string | undefined;
  force?: boolean | undefined;
};

interface ReviewJob {
  request: string;
  result: Promise<CodeReviewReport>;
}

function disabled(): Refusal {
  return new Refusal("plugin_disabled", "Code Review plugin is disabled.");
}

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
  readonly #reviews = new Map<string, ReviewJob>();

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
      if (this.#store === store) {
        this.#store = undefined;
      }
      if (this.#ctx === ctx) {
        this.#reviews.clear();
        this.#ctx = undefined;
      }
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
    this.#reviews.clear();
    this.#store?.close();
    this.#store = undefined;
    this.#ctx = undefined;
  }

  async #runAction(context: PluginActionContext): Promise<PluginActionResult> {
    const ctx = this.#ctx;
    if (!ctx) {
      throw disabled();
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

  async runReview(input: ReviewInput): Promise<CodeReviewReport> {
    const ctx = this.#ctx;
    const store = this.#store;
    if (!ctx || !store) {
      throw disabled();
    }
    const current = (): void => {
      if (this.#ctx !== ctx || ctx.signal.aborted) {
        throw disabled();
      }
    };
    const { path, agentId, force, ...target } = input;
    try {
      const prepared = await readReportSnapshot(
        ctx.readWorkspace(),
        target,
        path,
        ctx.signal,
      );
      current();
      const { snapshot } = prepared;
      // The immutable revision or the complete working-diff digest identifies
      // one persisted report. Different scopes merge into it in request order.
      const key = JSON.stringify([
        snapshot.taskId,
        snapshot.directoryId,
        snapshot.baseRef,
        snapshot.headSha,
      ]);
      const request = JSON.stringify([path, agentId, force === true]);
      const previous = this.#reviews.get(key);
      if (previous?.request === request) {
        return await previous.result;
      }
      const start = async (): Promise<CodeReviewReport> => {
        if (previous) {
          // An earlier failure belongs to its caller, not this independent request.
          await Promise.allSettled([previous.result]);
        }
        return this.#review({ ctx, store, prepared, input, current });
      };
      const result = start();
      const job = { request, result };
      this.#reviews.set(key, job);
      try {
        return await result;
      } finally {
        if (this.#reviews.get(key) === job) {
          this.#reviews.delete(key);
        }
      }
    } catch (error) {
      current();
      throw error;
    }
  }

  async #review({
    ctx,
    store,
    prepared,
    input,
    current,
  }: {
    ctx: HostPluginContext;
    store: CodeReviewStore;
    prepared: Awaited<ReturnType<typeof readReportSnapshot>>;
    input: ReviewInput;
    current: () => void;
  }): Promise<CodeReviewReport> {
    current();
    const { path, agentId, force } = input;
    const { snapshot, diffs: workingDiffs } = prepared;
    if (force !== true && (path === undefined || path === "")) {
      const cached = store.findReport(
        snapshot.taskId,
        snapshot.directoryId,
        snapshot.baseRef,
        snapshot.headSha,
        true,
      );
      if (cached) {
        return cached;
      }
    }

    const diffs =
      workingDiffs ??
      (await snapshot.readDiffs(
        path === undefined
          ? snapshot.changes.slice(0, MAX_REVIEW_FILES)
          : snapshot.changes.filter((item) => item.path === path),
      ));
    current();
    const complete =
      path === undefined &&
      diffs.length === snapshot.changes.length &&
      (snapshot.committedSnapshot === undefined
        ? snapshot.status.truncated
        : snapshot.status.comparison?.committed?.truncated) === false &&
      diffs.every((diff) => !diff.truncated);
    const docs = await snapshot.readProjectDocs();
    current();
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

    const { prompt, truncated, validFiles } = buildCodeReviewPrompt({
      snapshot,
      diffs,
      docs,
      ...(path === undefined ? {} : { focusPath: path }),
    });

    const sessionResult = await ctx.reviewSession().runReadOnly({
      signal: ctx.signal,
      taskId: snapshot.taskId,
      ...(snapshot.projectId !== null && snapshot.projectId !== ""
        ? { projectId: snapshot.projectId }
        : {}),
      ...(agentId !== undefined && agentId !== ""
        ? { preferredAgentId: agentId }
        : {}),
      ...(snapshot.executorAgentId !== null && snapshot.executorAgentId !== ""
        ? { excludeAgentId: snapshot.executorAgentId }
        : {}),
      prompt,
      name: `Code review #${String(snapshot.taskNumber)}`,
    });

    current();
    const parsedModel =
      sessionResult.available &&
      sessionResult.text !== undefined &&
      sessionResult.text !== ""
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
      ...(path === undefined && parsedModel
        ? { guide: parsedModel.guide }
        : {}),
      standardsUsed,
      findings: evaluated.findings,
      complete: complete && (!parsedModel || !truncated),
      ...(path === undefined ? {} : { replaceFilePath: path }),
    });
  }
}
