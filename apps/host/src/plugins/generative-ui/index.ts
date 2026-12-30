import type {
  GenerativeUiDiffRefResult,
  WorkspaceDiffHunk,
  WorkspaceDiffView,
} from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";
import type {
  HostPlugin,
  HostPluginContext,
  PluginWorkspaceService,
  PluginWorkspaceSnapshot,
} from "../types";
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

export const MAX_DIFF_REF_HUNKS = 8;
export const MAX_DIFF_REF_LINES = 240;

const DIFF_REF_CACHE_TTL_MS = 2000;
const SNAPSHOT_CACHE_MAX = 16;
const FILE_DIFF_CACHE_MAX = 64;

interface TimedCacheEntry<T> {
  promise: Promise<T>;
  expiresAt: number;
}

function getOrLoadCached<T>(
  cache: Map<string, TimedCacheEntry<T>>,
  key: string,
  maxEntries: number,
  ttlMs: number,
  now: () => number,
  load: () => Promise<T>,
): Promise<T> {
  const existing = cache.get(key);
  if (existing !== undefined && now() < existing.expiresAt) {
    // Refresh recency for bounded LRU eviction.
    cache.delete(key);
    cache.set(key, existing);
    return existing.promise;
  }
  let entry: TimedCacheEntry<T>;
  const promise = load().then(
    (value) => {
      if (cache.get(key) === entry) {
        entry.expiresAt = now() + ttlMs;
      }
      return value;
    },
    (error) => {
      if (cache.get(key) === entry) {
        cache.delete(key);
      }
      throw error;
    },
  );
  entry = {
    promise,
    expiresAt: Number.POSITIVE_INFINITY,
  };
  cache.delete(key);
  cache.set(key, entry);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    cache.delete(oldest);
  }
  return promise;
}

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.codePointAt(i);
    if (code !== undefined && code < 0x20) {
      return true;
    }
  }
  return false;
}

function optionalInt(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isInteger(raw) ? raw : undefined;
}

/** Validate and normalize a repo-relative file path for `DiffRef`. */
export function normalizeDiffRefPath(raw: string): string {
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  if (
    cleaned === "" ||
    cleaned.startsWith("/") ||
    /^[a-zA-Z]:\//u.test(cleaned) ||
    hasControlChar(cleaned)
  ) {
    throw new Refusal(
      "invalid_path",
      "DiffRef requires a clean repository-relative file path.",
    );
  }
  const parts = cleaned.split("/");
  if (
    parts.some(
      (part) =>
        part === "" ||
        part === "." ||
        part === ".." ||
        part.toLowerCase() === ".git",
    )
  ) {
    throw new Refusal(
      "invalid_path",
      "DiffRef path must not contain traversal or .git segments.",
    );
  }
  return cleaned;
}

function selectAndCapHunks(
  hunks: readonly WorkspaceDiffHunk[],
  options: {
    hunkIndex?: number;
    fromLine?: number;
    toLine?: number;
  },
): { hunks: WorkspaceDiffHunk[]; clipped: boolean } {
  let matched: WorkspaceDiffHunk[] = [...hunks];
  if (options.hunkIndex !== undefined) {
    const picked = hunks[options.hunkIndex];
    matched = picked ? [picked] : [];
  } else if (options.fromLine !== undefined || options.toLine !== undefined) {
    const start = options.fromLine ?? 1;
    const end = options.toLine ?? Number.MAX_SAFE_INTEGER;
    matched = hunks.filter((h) => {
      const hStart = h.newStart;
      const hEnd = h.newStart + Math.max(1, h.newLines) - 1;
      return hEnd >= start && hStart <= end;
    });
  }

  const out: WorkspaceDiffHunk[] = [];
  let remainingLines = MAX_DIFF_REF_LINES;
  let clipped = false;
  for (const hunk of matched) {
    if (out.length >= MAX_DIFF_REF_HUNKS || remainingLines <= 0) {
      clipped = true;
      break;
    }
    if (hunk.lines.length <= remainingLines) {
      out.push(hunk);
      remainingLines -= hunk.lines.length;
    } else {
      out.push({
        ...hunk,
        lines: hunk.lines.slice(0, remainingLines),
      });
      remainingLines = 0;
      clipped = true;
      break;
    }
  }
  return { hunks: out, clipped };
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
  readonly #cacheTtlMs: number;
  readonly #now: () => number;
  readonly #snapshotCache = new Map<
    string,
    TimedCacheEntry<PluginWorkspaceSnapshot>
  >();
  readonly #fileDiffCache = new Map<
    string,
    TimedCacheEntry<WorkspaceDiffView>
  >();
  #active = false;
  #ctx: HostPluginContext | undefined;

  constructor(options?: { cacheTtlMs?: number; now?: () => number }) {
    this.#cacheTtlMs = options?.cacheTtlMs ?? DIFF_REF_CACHE_TTL_MS;
    this.#now = options?.now ?? Date.now;
  }

  get id(): string {
    return GENERATIVE_UI_PLUGIN_ID;
  }

  get active(): boolean {
    return this.#active;
  }

  #readSnapshot(
    workspace: PluginWorkspaceService,
    taskId: string,
    directoryId?: string,
  ): Promise<PluginWorkspaceSnapshot> {
    const key = `${taskId}\0${directoryId ?? ""}`;
    return getOrLoadCached(
      this.#snapshotCache,
      key,
      SNAPSHOT_CACHE_MAX,
      this.#cacheTtlMs,
      this.#now,
      () =>
        workspace.readSnapshot({
          taskId,
          ...(directoryId === undefined ? {} : { directoryId }),
        }),
    );
  }

  #readFileDiff(
    snapshot: PluginWorkspaceSnapshot,
    file: string,
    from: string | null,
  ): Promise<WorkspaceDiffView> {
    const key = [
      snapshot.taskId,
      snapshot.directoryId,
      snapshot.headSha,
      snapshot.committedSnapshot ?? "",
      file,
      from ?? "",
    ].join("\0");
    return getOrLoadCached(
      this.#fileDiffCache,
      key,
      FILE_DIFF_CACHE_MAX,
      this.#cacheTtlMs,
      this.#now,
      () => snapshot.readDiff(file, from),
    );
  }

  activate(ctx: HostPluginContext): void {
    this.#active = true;
    this.#ctx = ctx;

    ctx.registerSessionTools(
      () => {
        if (!this.#active) {
          return [];
        }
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
        const file = normalizeDiffRefPath(args.string("file"));
        const taskIdArg = args.optionalString("taskId");
        const conversationId = args.optionalString("conversationId");
        const directoryId = args.optionalString("directoryId");
        const hunkIndex = optionalInt(args.raw("hunkIndex"));
        const fromLine = optionalInt(args.raw("fromLine"));
        const toLine = optionalInt(args.raw("toLine"));

        if (hunkIndex !== undefined && hunkIndex < 0) {
          throw new Refusal("invalid_range", "hunkIndex must be >= 0.");
        }
        if (
          (fromLine !== undefined && fromLine < 1) ||
          (toLine !== undefined && toLine < 1) ||
          (fromLine !== undefined && toLine !== undefined && fromLine > toLine)
        ) {
          throw new Refusal(
            "invalid_range",
            "fromLine/toLine must be positive integers with fromLine <= toLine.",
          );
        }

        const workspace = this.#ctx.readWorkspace();
        const taskId = await Promise.resolve(
          workspace.resolveTaskId({
            ...(taskIdArg === undefined ? {} : { taskId: taskIdArg }),
            ...(conversationId === undefined ? {} : { conversationId }),
          }),
        );
        if (taskId === undefined || taskId === "") {
          throw new Refusal(
            "task_context_required",
            "DiffRef requires an active task workspace context.",
          );
        }

        const snapshot = await this.#readSnapshot(
          workspace,
          taskId,
          directoryId,
        );
        if (this.#ctx !== ctx || ctx.signal.aborted) {
          throw new Refusal(
            "plugin_disabled",
            "Generative UI plugin is currently disabled.",
          );
        }
        const match = snapshot.changes.find((c) => c.path === file);
        const diff = await this.#readFileDiff(
          snapshot,
          file,
          match?.from ?? null,
        );
        const { hunks, clipped } = selectAndCapHunks(diff.hunks, {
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
          truncated: diff.truncated || clipped,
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
    this.#snapshotCache.clear();
    this.#fileDiffCache.clear();
  }
}
