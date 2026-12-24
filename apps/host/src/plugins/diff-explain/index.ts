import { join } from "node:path";
import type {
  DiffExplainLocalResult,
  DiffExplainReport,
  PluginActionContext,
  PluginActionResult,
} from "@yuki/client-contracts";
import { Refusal } from "../../wire";
import type { HostPlugin, HostPluginContext } from "../types";
import {
  buildDiffExplainPrompt,
  buildLocalExplainPrompt,
  deterministicDiffLayers,
  deterministicLocalExplain,
  parseLocalExplainOutput,
  parseModelDiffExplain,
} from "./analyzer";
import {
  DIFF_EXPLAIN_ACTION_ID,
  DIFF_EXPLAIN_MANIFEST,
  DIFF_EXPLAIN_PLUGIN_ID,
} from "./manifest";
import { DiffExplainStore } from "./store";

export {
  DIFF_EXPLAIN_ACTION_ID,
  DIFF_EXPLAIN_MANIFEST,
  DIFF_EXPLAIN_PLUGIN_ID,
} from "./manifest";
export { DiffExplainStore } from "./store";

/**
 * Built-in `yuki.diff-explain` host plugin:
 * - Caches logical layer walkthroughs and per-file viewed status per `(taskId, directoryId, baseRef, headSha)`.
 * - Supports read-only local explanation of selected diff lines without touching Worker state.
 */
export class DiffExplainPlugin implements HostPlugin {
  readonly manifest = DIFF_EXPLAIN_MANIFEST;
  #store: DiffExplainStore | undefined;
  #ctx: HostPluginContext | undefined;

  get id(): string {
    return DIFF_EXPLAIN_PLUGIN_ID;
  }

  activate(ctx: HostPluginContext): void {
    const store = new DiffExplainStore(
      join(ctx.dataDir, "plugins", "diff-explain.db"),
    );
    this.#store = store;
    this.#ctx = ctx;
    ctx.track(() => {
      store.close();
      if (this.#store === store) this.#store = undefined;
      if (this.#ctx === ctx) this.#ctx = undefined;
    });

    ctx.registerWireOp(
      "diffExplain",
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
      "diffExplain",
      "run",
      async (args) => {
        const report = await this.explainDiff({
          taskId: args.string("taskId"),
          ...(args.optionalString("directoryId") === undefined
            ? {}
            : { directoryId: args.optionalString("directoryId")! }),
          ...(args.optionalString("committed") === undefined
            ? {}
            : { committed: args.optionalString("committed")! }),
          ...(args.optionalBoolean("force") === undefined
            ? {}
            : { force: args.optionalBoolean("force")! }),
        });
        return { report };
      },
      { unordered: true },
    );

    ctx.registerWireOp("diffExplain", "setViewed", (args) => {
      const taskId = args.string("taskId");
      const directoryId = args.string("directoryId");
      const baseRef = args.string("baseRef");
      const headSha = args.string("headSha");
      const path = args.string("path");
      const viewed = args.optionalBoolean("viewed");
      if (viewed === undefined) {
        throw new TypeError("diffExplain.setViewed needs viewed");
      }
      const viewedFiles = store.setFileViewed({
        taskId,
        directoryId,
        baseRef,
        headSha,
        path,
        viewed,
      });
      return { viewedFiles };
    });

    ctx.registerWireOp(
      "diffExplain",
      "explainSelection",
      async (args) => {
        const result = await this.explainSelection({
          ...(args.optionalString("taskId") === undefined
            ? {}
            : { taskId: args.optionalString("taskId")! }),
          path: args.string("path"),
          snippet: args.string("snippet"),
          ...(args.optionalString("lineRange") === undefined
            ? {}
            : { lineRange: args.optionalString("lineRange")! }),
        });
        return { explanation: result };
      },
      { unordered: true },
    );

    ctx.registerAction({
      id: DIFF_EXPLAIN_ACTION_ID,
      label: "Explain Diff",
      labelKey: "pluginActionDiffExplain",
      description:
        "Group changes into logical walkthrough layers or explain selected lines",
      icon: "book",
      slots: ["changes.toolbar", "diff.annotation"],
      slash: "explain",
      slashHint: "[--force]",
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
      throw new Refusal("plugin_disabled", "Diff Explain plugin is disabled.");
    }
    if (context.snippet && context.path) {
      const local = await this.explainSelection({
        ...(context.taskId === undefined ? {} : { taskId: context.taskId }),
        path: context.path,
        snippet: context.snippet,
        ...(context.lineRange === undefined
          ? {}
          : { lineRange: context.lineRange }),
      });
      return {
        ok: true,
        kind: "report_card",
        title: local.title,
        summary: local.explanation,
        data: local,
        uiHint: "show_local_explain",
      };
    }

    const taskId = ctx.readWorkspace().resolveTaskId({
      ...(context.taskId === undefined ? {} : { taskId: context.taskId }),
      ...(context.conversationId === undefined
        ? {}
        : { conversationId: context.conversationId }),
    });
    if (!taskId) {
      throw new Refusal(
        "task_required",
        "Open a task or task workspace before running /explain.",
      );
    }
    const rawArgs = context.args?.trim() ?? "";
    const force =
      context.force === true || /(?:^|\s)--force(?:\s|$)/u.test(rawArgs);
    const report = await this.explainDiff({
      taskId,
      ...(context.directoryId === undefined
        ? {}
        : { directoryId: context.directoryId }),
      ...(context.committed === undefined
        ? {}
        : { committed: context.committed }),
      force,
    });
    return {
      ok: true,
      kind: "diff_groups",
      title: `Diff Explain · ${String(report.layers.length)}`,
      summary: report.overview,
      data: report,
      uiHint: "show_explain",
    };
  }

  async explainDiff(input: {
    taskId: string;
    directoryId?: string;
    committed?: string;
    force?: boolean;
  }): Promise<DiffExplainReport> {
    const ctx = this.#ctx;
    const store = this.#store;
    if (!ctx || !store) {
      throw new Refusal("plugin_disabled", "Diff Explain plugin is disabled.");
    }
    const snapshot = await ctx.readWorkspace().readSnapshot({
      taskId: input.taskId,
      ...(input.directoryId === undefined
        ? {}
        : { directoryId: input.directoryId }),
      ...(input.committed === undefined ? {} : { committed: input.committed }),
    });

    if (!input.force) {
      const cached = store.findReport(
        snapshot.taskId,
        snapshot.directoryId,
        snapshot.baseRef,
        snapshot.headSha,
      );
      if (cached) return cached;
    }

    if (snapshot.changes.length === 0) {
      return store.saveReport({
        taskId: snapshot.taskId,
        directoryId: snapshot.directoryId,
        baseRef: snapshot.baseRef,
        headSha: snapshot.headSha,
        overview: "No changed files to explain in the current diff.",
        layers: [],
      });
    }

    const sessionResult = await ctx.reviewSession().runReadOnly({
      taskId: snapshot.taskId,
      ...(snapshot.projectId ? { projectId: snapshot.projectId } : {}),
      ...(snapshot.executorAgentId
        ? { excludeAgentId: snapshot.executorAgentId }
        : {}),
      prompt: buildDiffExplainPrompt(snapshot),
      name: `Diff explain #${String(snapshot.taskNumber)}`,
    });

    const parsedModel =
      sessionResult.available && sessionResult.text
        ? parseModelDiffExplain(sessionResult.text, snapshot.changes)
        : null;

    const grouped = parsedModel ?? deterministicDiffLayers(snapshot.changes);
    return store.saveReport({
      taskId: snapshot.taskId,
      directoryId: snapshot.directoryId,
      baseRef: snapshot.baseRef,
      headSha: snapshot.headSha,
      overview: grouped.overview,
      layers: grouped.layers,
    });
  }

  async explainSelection(input: {
    taskId?: string;
    path: string;
    snippet: string;
    lineRange?: string;
  }): Promise<DiffExplainLocalResult> {
    const ctx = this.#ctx;
    if (!ctx) {
      throw new Refusal("plugin_disabled", "Diff Explain plugin is disabled.");
    }
    const sessionResult = await ctx.reviewSession().runReadOnly({
      ...(input.taskId ? { taskId: input.taskId } : {}),
      prompt: buildLocalExplainPrompt(input),
      name: `Explain selection ${input.path}`,
    });
    const parsed =
      sessionResult.available && sessionResult.text
        ? parseLocalExplainOutput(
            sessionResult.text,
            input.path,
            input.lineRange,
          )
        : null;
    return parsed ?? deterministicLocalExplain(input);
  }
}
