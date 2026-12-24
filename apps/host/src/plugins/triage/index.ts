import { join } from "node:path";
import type {
  PluginActionContext,
  PluginActionResult,
  TriageReport,
} from "@yuki/client-contracts";
import { Refusal } from "../../wire";
import type { HostPlugin, HostPluginContext } from "../types";
import { analyzeTriageCandidates, type TriageComparisonFact } from "./analyzer";
import {
  TRIAGE_ACTION_ID,
  TRIAGE_MANIFEST,
  TRIAGE_PLUGIN_ID,
} from "./manifest";
import { TriageStore } from "./store";

export {
  TRIAGE_ACTION_ID,
  TRIAGE_MANIFEST,
  TRIAGE_PLUGIN_ID,
} from "./manifest";
export { analyzeTriageCandidates } from "./analyzer";
export { TriageStore } from "./store";

const MAX_LIVE_WORKSPACE_PROBES = 12;

/**
 * Built-in optional `yuki.triage` host plugin:
 * - Read-only identification of duplicate, superseded, and severely drifted tasks/worktrees.
 * - Combines board tasks, `workspace-comparison`, and `cleanup` facts.
 * - Strictly advisory: never closes tasks, edits files, or deletes worktrees.
 */
export class TriagePlugin implements HostPlugin {
  readonly manifest = TRIAGE_MANIFEST;
  #store: TriageStore | undefined;
  #ctx: HostPluginContext | undefined;

  get id(): string {
    return TRIAGE_PLUGIN_ID;
  }

  activate(ctx: HostPluginContext): void {
    const store = new TriageStore(join(ctx.dataDir, "plugins", "triage.db"));
    this.#store = store;
    this.#ctx = ctx;
    ctx.track(() => {
      store.close();
      if (this.#store === store) this.#store = undefined;
      if (this.#ctx === ctx) this.#ctx = undefined;
    });

    ctx.registerWireOp(
      "triage",
      "latest",
      (args) => {
        const projectId = args.optionalString("projectId");
        return { report: store.latest(projectId) };
      },
      { unordered: true },
    );

    ctx.registerWireOp(
      "triage",
      "analyze",
      async (args) => {
        const projectId = args.optionalString("projectId");
        const report = await this.analyze({
          ...(projectId === undefined ? {} : { projectId }),
        });
        return { report };
      },
      { unordered: true },
    );

    ctx.registerAction({
      id: TRIAGE_ACTION_ID,
      label: "Triage",
      labelKey: "pluginActionTriage",
      description:
        "Scan tasks & worktrees for duplicate, superseded, or drifted candidates (read-only)",
      icon: "funnel",
      slots: ["inbox.toolbar", "tasks.toolbar"],
      slash: "triage",
      palette: true,
      compact: true,
      scopes: ["inbox", "tasks", "task"],
      run: (context) => this.#runAction(context),
    });
  }

  deactivate(): void {
    this.#store?.close();
    this.#store = undefined;
    this.#ctx = undefined;
  }

  async #runAction(context: PluginActionContext): Promise<PluginActionResult> {
    const report = await this.analyze({
      ...(context.projectId === undefined
        ? {}
        : { projectId: context.projectId }),
    });
    return {
      ok: true,
      kind: "report_card",
      title: `Triage · ${String(report.candidates.length)}`,
      summary: report.summary,
      data: report,
      uiHint: "show_triage",
    };
  }

  async analyze(input: { projectId?: string } = {}): Promise<TriageReport> {
    const ctx = this.#ctx;
    const store = this.#store;
    if (!ctx || !store) {
      throw new Refusal("plugin_disabled", "Triage plugin is disabled.");
    }
    const workspace = ctx.readWorkspace();
    const tasks = workspace.listTasks();
    const workspaces = workspace.listWorkspaces();

    // Probe live workspace-comparison facts for up to MAX_LIVE_WORKSPACE_PROBES active worktree tasks
    // so drift/superseded detection works immediately without requiring a manual cleanup scan first.
    const comparisons = new Map<string, TriageComparisonFact>();
    const activeWorktreeTasks = tasks
      .filter(
        (t) =>
          !t.archivedAt &&
          t.status !== "done" &&
          t.status !== "cancelled" &&
          t.workspaceMode === "worktree" &&
          (input.projectId == null || t.projectId === input.projectId),
      )
      .slice(0, MAX_LIVE_WORKSPACE_PROBES);

    for (const task of activeWorktreeTasks) {
      try {
        const snap = await workspace.readSnapshot({ taskId: task.id });
        if (snap.status.comparison) {
          comparisons.set(task.id, {
            taskId: task.id,
            comparison: snap.status.comparison,
            uncommitted: snap.status.changes.length,
          });
        }
      } catch {
        // Offline machine or unmade worktree: skip without failing triage.
      }
    }

    const result = analyzeTriageCandidates({
      tasks,
      workspaces,
      comparisons,
      projectId: input.projectId ?? null,
    });

    return store.save({
      projectId: input.projectId ?? null,
      scannedTasks: result.scannedTasks,
      summary: result.summary,
      candidates: result.candidates,
    });
  }
}
