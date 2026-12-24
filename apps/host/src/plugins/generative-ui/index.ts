import type {
  GenerativeUiDiffRefResult,
  WorkspaceDiffHunk,
} from "@yuki/client-contracts";
import { Refusal } from "../../wire";
import type { HostPlugin, HostPluginContext } from "../types";
import { GENERATIVE_UI_MANIFEST, GENERATIVE_UI_PLUGIN_ID } from "./manifest";
import {
  buildGenerativeUiTools,
  GENERATIVE_UI_TOOL_INSTRUCTIONS,
} from "./tools";

export {
  GENERATIVE_UI_MANIFEST,
  GENERATIVE_UI_PLUGIN_ID,
} from "./manifest";
export { WIDGET_GUIDE_TOPICS, widgetGuideFor } from "./guide";
export type { WidgetGuideTopic } from "./guide";
export {
  buildGenerativeUiTools,
  GENERATIVE_UI_TOOL_INSTRUCTIONS,
  MAX_WIDGET_CODE_CHARS,
} from "./tools";

function optionalInt(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) ? raw : undefined;
}

function filterHunks(
  hunks: readonly WorkspaceDiffHunk[],
  options: {
    hunkIndex?: number;
    fromLine?: number;
    toLine?: number;
  },
): WorkspaceDiffHunk[] {
  if (
    options.hunkIndex !== undefined &&
    Number.isInteger(options.hunkIndex) &&
    options.hunkIndex >= 0
  ) {
    const picked = hunks[options.hunkIndex];
    return picked ? [picked] : [];
  }
  if (options.fromLine !== undefined || options.toLine !== undefined) {
    const start = options.fromLine ?? 1;
    const end = options.toLine ?? Number.MAX_SAFE_INTEGER;
    return hunks.filter((h) => {
      const hStart = h.newStart;
      const hEnd = h.newStart + Math.max(1, h.newLines) - 1;
      return hEnd >= start && hStart <= end;
    });
  }
  return [...hunks];
}

/**
 * Built-in Yuki host plugin providing dual-engine Generative UI:
 * - `render_ui`: native OpenUI Lang views (inline code diffs with explanations, walkthroughs, tables, checklists)
 * - `show_widget`: sandboxed HTML/SVG/JS widgets
 * - `read_widget_guide`: on-demand schemas & recipes
 * - `generativeUi.resolveDiff`: read-only live git diff resolution for `DiffRef` across local & SSH worktrees
 */
export class GenerativeUiPlugin implements HostPlugin {
  readonly manifest = GENERATIVE_UI_MANIFEST;
  #active = false;
  #ctx: HostPluginContext | undefined;

  get id(): string {
    return GENERATIVE_UI_PLUGIN_ID;
  }

  get active(): boolean {
    return this.#active;
  }

  activate(ctx: HostPluginContext): void {
    this.#active = true;
    this.#ctx = ctx;

    ctx.registerSessionTools(
      () => {
        if (!this.#active) return [];
        return buildGenerativeUiTools({ isActive: () => this.#active });
      },
      { instructions: GENERATIVE_UI_TOOL_INSTRUCTIONS },
    );

    ctx.registerWireOp(
      "generativeUi",
      "resolveDiff",
      async (args): Promise<GenerativeUiDiffRefResult> => {
        if (!this.#active || !this.#ctx) {
          throw new Refusal(
            "plugin_disabled",
            "Generative UI plugin is currently disabled.",
          );
        }
        const file = args.string("file").trim();
        if (!file) {
          throw new Refusal("invalid_path", "DiffRef requires a file path.");
        }
        const taskIdArg = args.optionalString("taskId");
        const conversationId = args.optionalString("conversationId");
        const directoryId = args.optionalString("directoryId");
        const hunkIndex = optionalInt(args.raw("hunkIndex"));
        const fromLine = optionalInt(args.raw("fromLine"));
        const toLine = optionalInt(args.raw("toLine"));

        const workspace = this.#ctx.readWorkspace();
        const taskId = workspace.resolveTaskId({
          ...(taskIdArg === undefined ? {} : { taskId: taskIdArg }),
          ...(conversationId === undefined ? {} : { conversationId }),
        });
        if (!taskId) {
          throw new Refusal(
            "task_context_required",
            "DiffRef requires an active task workspace context.",
          );
        }

        const snapshot = await workspace.readSnapshot({
          taskId,
          ...(directoryId === undefined ? {} : { directoryId }),
        });
        const match = snapshot.changes.find((c) => c.path === file);
        const diff = await snapshot.readDiff(file, match?.from ?? null);
        const hunks = filterHunks(diff.hunks, {
          ...(hunkIndex === undefined ? {} : { hunkIndex }),
          ...(fromLine === undefined ? {} : { fromLine }),
          ...(toLine === undefined ? {} : { toLine }),
        });

        return {
          file: diff.path,
          branch: snapshot.branch,
          baseRef: snapshot.baseRef,
          headSha: snapshot.headSha,
          binary: diff.binary,
          truncated: diff.truncated,
          plus: match?.plus ?? 0,
          minus: match?.minus ?? 0,
          hunks,
        };
      },
      { unordered: true },
    );
  }

  deactivate(): void {
    this.#active = false;
    this.#ctx = undefined;
  }
}
