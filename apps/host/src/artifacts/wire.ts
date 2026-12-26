/*
 * Host wire registration for the Artifact system:
 * - State targets: `artifacts` (`list`) and dynamic `artifacts.<id>` (`meta`, `versions`).
 * - Operations: all actions declared in `OPERATION_ACTIONS.artifacts`.
 */
import {
  ARTIFACT_TEMPLATES,
  isArtifactKind,
  isShowWidgetTool,
  MAX_BINARY_ARTIFACT_BYTES,
  MAX_TEXT_ARTIFACT_BYTES,
  messageArtifactsOf,
  type AgentMessage,
  type ArtifactActor,
  type ArtifactArgs,
  type ArtifactDbRequest,
  type ArtifactPageRequest,
  type ArtifactKind,
  type ArtifactResults,
  type MessageArtifactRef,
  type TaskArtifactEntry,
  type WorkspaceTarget,
} from "@yuki/client-contracts";
import { validWorkspacePath } from "@yuki/reposcan/workspace-file";
import { fileSize } from "../attachments";
import type {
  Conversations,
  MessageRecord,
  Timeline,
} from "../conversations/store";
import type { Wire } from "../pipe/wire-service";
import type { Projects } from "../projects";
import type { Store } from "../store";
import type { BoundCheckout, Owner } from "../tasks/task-workspace";
import { op, publish, Refusal } from "../wire";
import type { Artifacts } from "./index";
import { artifactData } from "./db";
import { artifactComments } from "./comments";
import { ArtifactSharing } from "./lan";
import { artifactRuntime } from "./runtime";
import { artifactVersion, resourceChunk } from "./preview";
import { artifactTemplate } from "./templates";
import { writeLocalArtifact } from "./workspace-io";

const USER_ACTOR: ArtifactActor = { kind: "user", agentId: null };
const KV_RATE_LIMIT_PER_SEC = 20;
const KV_RATE_WINDOW_MS = 1_000;

export interface ArtifactWireDeps {
  wire: Wire;
  store: Store;
  artifacts: Artifacts;
  conversations: Pick<Conversations, "get">;
  timeline: Pick<Timeline, "get" | "setData">;
  projects: Pick<Projects, "get">;
  /** Resolve a `WorkspaceTarget` into a bound checkout (local or SSH remote). */
  workspaceWhere: (
    owner: Owner,
    directoryId?: string,
  ) => Promise<BoundCheckout>;
  /** Record a task timeline `'artifact'` entry when a user creates/restores a task artifact. */
  recordTaskArtifact?:
    | ((taskId: string, actor: ArtifactActor, entry: TaskArtifactEntry) => void)
    | undefined;
  /** Notify wire subscribers when a conversation message gains `data.artifacts`. */
  conversationChanged?: ((conversationId: string) => void) | undefined;
  /** Notify task subscribers when an artifact linked to a task is updated/deleted/restored. */
  taskChanged?: ((taskId: string) => void) | undefined;
  now?: (() => number) | undefined;
}

/** Attach or update a compact `MessageArtifactRef` inside `message.data.artifacts`. */
export function attachMessageArtifactRef(
  timeline: Pick<Timeline, "get" | "setData">,
  messageId: string,
  ref: MessageArtifactRef,
): MessageRecord | undefined {
  const row = timeline.get(messageId);
  if (row === undefined) return undefined;
  const existing = messageArtifactsOf(row.data);
  const index = existing.findIndex(
    (entry) =>
      entry.artifactId === ref.artifactId && entry.version === ref.version,
  );
  const next =
    index >= 0
      ? existing.map((entry, at) => (at === index ? ref : entry))
      : [...existing, ref];
  timeline.setData(messageId, { ...row.data, artifacts: next });
  return timeline.get(messageId);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function looksTruncated(value: string): boolean {
  return /… \(\d+ characters\)$/.test(value);
}

function extractWidgetFromActivity(
  message: MessageRecord,
  blockId: string,
): { code?: string; title?: string } {
  const activity = message.data.activity;
  if (!Array.isArray(activity)) return {};
  for (const item of activity) {
    if (!isObject(item)) continue;
    if (item.id !== blockId) continue;
    const details = isObject(item.details) ? item.details : undefined;
    const input = isObject(item.input) ? item.input : undefined;
    const detailCode =
      typeof details?.widget_code === "string"
        ? details.widget_code
        : undefined;
    const inputCode =
      typeof input?.widget_code === "string" &&
      !looksTruncated(input.widget_code)
        ? input.widget_code
        : undefined;
    const title =
      typeof details?.title === "string" && details.title.trim() !== ""
        ? details.title.trim()
        : typeof input?.title === "string" && input.title.trim() !== ""
          ? input.title.trim()
          : undefined;
    const code = detailCode ?? inputCode;
    return {
      ...(code !== undefined ? { code } : {}),
      ...(title !== undefined ? { title } : {}),
    };
  }
  return {};
}

function extractWidgetFromSessionTranscript(
  store: Store,
  conversationId: string,
  taskId: string | undefined,
  blockId: string,
): { code?: string; title?: string } {
  const escapedBlockId = blockId.replace(/[\\%_]/g, "\\$&");
  const pattern = `%${escapedBlockId}%`;
  const rows =
    taskId !== undefined
      ? store.all<{ message: string }>(
          `SELECT e.message
             FROM session_entry e
             JOIN session s ON s.id = e.session_id
            WHERE (s.conversation_id = ? OR s.task_id = ?)
              AND e.message LIKE ? ESCAPE '\\'
            ORDER BY e.rowid DESC
            LIMIT 50`,
          conversationId,
          taskId,
          pattern,
        )
      : store.all<{ message: string }>(
          `SELECT e.message
             FROM session_entry e
             JOIN session s ON s.id = e.session_id
            WHERE s.conversation_id = ?
              AND e.message LIKE ? ESCAPE '\\'
            ORDER BY e.rowid DESC
            LIMIT 50`,
          conversationId,
          pattern,
        );

  let foundCode: string | undefined;
  let foundTitle: string | undefined;

  for (const row of rows) {
    let parsed: AgentMessage;
    try {
      parsed = JSON.parse(row.message) as AgentMessage;
    } catch {
      continue;
    }
    if (parsed.role === "toolResult" && parsed.toolCallId === blockId) {
      const details = isObject(parsed.details) ? parsed.details : undefined;
      if (
        typeof details?.widget_code === "string" &&
        details.widget_code.trim() !== ""
      ) {
        foundCode = details.widget_code;
      }
      if (typeof details?.title === "string" && details.title.trim() !== "") {
        foundTitle = details.title.trim();
      }
      if (foundCode !== undefined) break;
    } else if (parsed.role === "assistant") {
      for (const part of parsed.content) {
        if (
          part.type === "toolCall" &&
          part.id === blockId &&
          isShowWidgetTool(part.name)
        ) {
          const args = isObject(part.arguments) ? part.arguments : undefined;
          if (
            typeof args?.widget_code === "string" &&
            args.widget_code.trim() !== ""
          ) {
            foundCode = args.widget_code;
          }
          if (typeof args?.title === "string" && args.title.trim() !== "") {
            foundTitle = args.title.trim();
          }
          if (foundCode !== undefined) break;
        }
      }
      if (foundCode !== undefined) break;
    }
  }
  return {
    ...(foundCode !== undefined ? { code: foundCode } : {}),
    ...(foundTitle !== undefined ? { title: foundTitle } : {}),
  };
}

function deriveMessageTitle(
  text: string,
  kind: "markdown" | "mermaid",
): string {
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("```")) continue;
    const heading = trimmed.replace(/^#+\s*/, "").trim();
    if (heading !== "") {
      return heading.length > 60
        ? `${heading.slice(0, 60).trim()}...`
        : heading;
    }
  }
  return kind === "mermaid" ? "Mermaid Diagram" : "Saved Note";
}

function parseWorkspaceTarget(raw: unknown): {
  owner: Owner;
  directoryId?: string;
} {
  if (!isObject(raw)) {
    throw new Refusal("bad_args", "target must be an object");
  }
  const taskId = typeof raw.taskId === "string" ? raw.taskId.trim() : "";
  const conversationId =
    typeof raw.conversationId === "string" ? raw.conversationId.trim() : "";
  if (taskId !== "" && conversationId !== "") {
    throw new Refusal(
      "bad_args",
      "Specify either target.taskId or target.conversationId, not both",
    );
  }
  if (taskId === "" && conversationId === "") {
    throw new Refusal(
      "bad_args",
      "target must specify taskId or conversationId",
    );
  }
  const directoryId =
    typeof raw.directoryId === "string" && raw.directoryId.trim() !== ""
      ? raw.directoryId.trim()
      : undefined;
  return {
    owner: taskId !== "" ? taskId : { conversationId },
    ...(directoryId === undefined ? {} : { directoryId }),
  };
}

export function registerArtifactsWire(deps: ArtifactWireDeps): () => void {
  const { wire, store, artifacts } = deps;
  const now = deps.now ?? Date.now;

  /** Per-artifact sliding-window timestamps for `kvSet`/`kvDelete`/`kvClear` rate limiting. */
  const kvWrites = new Map<string, number[]>();
  const checkKvRate = (artifactId: string): void => {
    const t = now();
    const cut = t - KV_RATE_WINDOW_MS;
    for (const [id, timestamps] of kvWrites) {
      if (id === artifactId) continue;
      if (
        timestamps.length === 0 ||
        timestamps[timestamps.length - 1]! <= cut
      ) {
        kvWrites.delete(id);
      }
    }
    const recent = (kvWrites.get(artifactId) ?? []).filter((ts) => ts > cut);
    if (recent.length >= KV_RATE_LIMIT_PER_SEC) {
      if (recent.length === 0) kvWrites.delete(artifactId);
      else kvWrites.set(artifactId, recent);
      throw new Refusal(
        "rate_limited",
        "too many artifact state writes; try again shortly",
        { artifactId },
      );
    }
    recent.push(t);
    kvWrites.set(artifactId, recent);
  };

  const sharing = new ArtifactSharing(artifacts);
  const pageAccess = (id: string, version: number) => {
    const { detail, view } = artifactVersion(artifacts, id, version);
    const granted = detail.versions[0]?.capabilities ?? [];
    return {
      capabilities: (view.capabilities ?? []).filter((cap) =>
        granted.includes(cap),
      ),
      currentVersion: detail.currentVersion,
    };
  };

  /** Bind the page to one version. Never forward a page-provided id, actor, grant or target. */
  async function pageCall(
    id: string,
    version: number,
    call: ArtifactPageRequest,
  ): Promise<ArtifactResults["page"]> {
    if (!isObject(call))
      throw new Refusal("bad_args", "Expected a page request");
    const { capabilities: caps, currentVersion } = pageAccess(id, version);
    const cap = call.capability;
    if (!caps.includes(cap) && !(cap === "artifact" && caps.includes("self")))
      throw new Refusal("not_granted", "Capability unavailable");
    if (cap === "comments")
      return { comments: artifactComments(store, id, version) };
    if (currentVersion !== version)
      throw new Refusal(
        "version_conflict",
        "version_conflict: reload the newest version",
      );
    if (cap === "db") {
      const action = call.request?.action;
      if (["batch", "set", "delete", "update"].includes(action))
        checkKvRate(id);
      else if (!["get", "query", "watch", "stats"].includes(action))
        throw new Refusal("not_granted", "Database operation unavailable");
      return artifactData(artifacts, id, call.request);
    }
    if (cap === "assets") {
      if (call.request?.action === "put" || call.request?.action === "delete")
        checkKvRate(id);
      return artifacts.asset(id, call.request, version);
    }
    if (cap !== "artifact" || !isObject(call.request))
      throw new Refusal("bad_args", "Invalid page request");
    checkKvRate(id);
    const { content, files, summary } = call.request;
    if (
      (content === undefined) === (files === undefined) ||
      (content !== undefined &&
        (typeof content !== "string" || !content.trim())) ||
      (files !== undefined && (!Array.isArray(files) || !files.length)) ||
      (summary !== undefined &&
        (typeof summary !== "string" || summary.length > 500))
    ) {
      throw new Refusal(
        "bad_args",
        "Publish one document or a set of file changes",
      );
    }
    const actor: ArtifactActor = { kind: "system", agentId: null };
    const written = await artifacts.write({
      actor,
      artifactId: id,
      expectedVersion: version,
      files,
      bytes: content === undefined ? undefined : Buffer.from(content),
      summary: summary ?? "Saved from page",
    });
    if (!written.unchanged && written.artifact.taskId !== null) {
      deps.recordTaskArtifact?.(written.artifact.taskId, actor, {
        artifactId: id,
        title: written.artifact.title,
        version: written.version.version,
        kind: "html",
        summary: written.version.summary,
      });
    }
    return { version: written.version.version };
  }

  /** Dynamic `artifacts.<id>` target registrations. */
  const shown = new Map<string, () => void>();
  const showArtifact = (id: string): void => {
    if (shown.has(id)) return;
    shown.set(
      id,
      publish(wire, `artifacts.${id}`, {
        meta: () => artifacts.get(id) ?? null,
        versions: () => artifacts.versions(id),
      }),
    );
  };

  // Publish every existing non-deleted artifact target on startup.
  const existingRows = store.all<{ id: string }>(
    "SELECT id FROM artifact WHERE deleted_at IS NULL",
  );
  for (const row of existingRows) {
    showArtifact(row.id);
  }

  const taskIdOfArtifact = (artifactId: string): string | null => {
    const row = store.get<{ task_id: string | null }>(
      "SELECT task_id FROM artifact WHERE id = ?",
      artifactId,
    );
    return row?.task_id ?? null;
  };

  const offs: (() => void)[] = [
    publish(
      wire,
      "artifacts",
      {
        list: () => artifacts.list({ includeArchived: true, limit: 200 }),
      },
      { eager: true },
    ),
    artifacts.onChange(({ artifactId, kind }) => {
      if (kind === "kv") {
        wire.pushNow(`artifacts.${artifactId}`);
        return;
      }
      if (kind === "deleted") {
        kvWrites.delete(artifactId);
      }
      if (kind === "created" || kind === "restored") {
        showArtifact(artifactId);
      }
      wire.pushNow("artifacts");
      wire.pushNow(`artifacts.${artifactId}`);
      const taskId = taskIdOfArtifact(artifactId);
      if (taskId !== null) {
        deps.taskChanged?.(taskId);
      }
    }),
    () => {
      for (const off of shown.values()) off();
      shown.clear();
      kvWrites.clear();
      void sharing.close();
    },

    op(wire, "artifacts", "runtime", (args): ArtifactResults["runtime"] => ({
      script: artifactRuntime,
      capabilities: pageAccess(
        args.string("artifactId"),
        args.integer("version"),
      ).capabilities,
    })),
    op(
      wire,
      "artifacts",
      "page",
      async (args) =>
        pageCall(
          args.string("artifactId"),
          args.integer("version"),
          args.raw("call") as ArtifactPageRequest,
        ),
      { unordered: true },
    ),
    op(
      wire,
      "artifacts",
      "data",
      async (args) => {
        const id = args.string("artifactId");
        if (artifacts.get(id)?.kind !== "html")
          throw new Refusal("not_found", "Expected an HTML artifact");
        return artifactData(
          artifacts,
          id,
          args.raw("request") as ArtifactDbRequest,
        );
      },
      { unordered: true },
    ),
    op(
      wire,
      "artifacts",
      "storage",
      async (args): Promise<ArtifactResults["storage"]> => {
        const id = args.string("artifactId");
        const detail = artifacts.get(id);
        if (detail?.kind !== "html")
          throw new Refusal("not_found", "Expected an HTML artifact");
        const stats = await artifactData(artifacts, id, { action: "stats" });
        const assetBytes =
          store.value<number>(
            "SELECT coalesce(sum(size),0) FROM artifact_asset WHERE artifact_id=?",
            id,
          ) ?? 0;
        const versionBytes = detail.versions.reduce(
          (total, v) =>
            total +
            v.size +
            (v.files ?? []).reduce((sum, f) => sum + f.size, 0),
          0,
        );
        return {
          kvBytes: detail.kvBytes,
          dbBytes: stats.bytes ?? 0,
          documents: stats.count ?? 0,
          assetBytes,
          versionBytes,
        };
      },
    ),
    op(wire, "artifacts", "comments", (args) => {
      const id = args.string("artifactId");
      const version = args.integer("version");
      const add = args.raw("add") as ArtifactArgs["comments"]["add"];
      return { comments: artifactComments(store, id, version, add) };
    }),
    op(wire, "artifacts", "openBrowser", async (args) =>
      sharing.open(args.string("artifactId"), args.optionalInteger("version")),
    ),
    op(wire, "artifacts", "lan", async (args) => {
      const action = args.string("action");
      if (action !== "start" && action !== "stop" && action !== "status")
        throw new Refusal("bad_args", "Unknown LAN action");
      return sharing.lan(args.string("artifactId"), action);
    }),

    op(wire, "artifacts", "list", (args): ArtifactResults["list"] => {
      const rawKind = args.optionalString("kind");
      let kind: ArtifactKind | undefined;
      if (rawKind !== undefined) {
        if (!isArtifactKind(rawKind)) {
          throw new Refusal("bad_kind", `unknown artifact kind: ${rawKind}`);
        }
        kind = rawKind;
      }
      return {
        artifacts: artifacts.list({
          projectId: args.optionalString("projectId"),
          taskId: args.optionalString("taskId"),
          conversationId: args.optionalString("conversationId"),
          kind,
          query: args.optionalString("query"),
          includeArchived: args.optionalBoolean("includeArchived"),
          limit: args.optionalInteger("limit"),
        }),
      };
    }),

    op(wire, "artifacts", "get", (args): ArtifactResults["get"] => {
      const artifactId = args.string("artifactId");
      const artifact = artifacts.get(artifactId);
      if (artifact === undefined) {
        throw new Refusal("not_found", `no such artifact: ${artifactId}`, {
          artifactId,
        });
      }
      showArtifact(artifact.id);
      return { artifact };
    }),

    op(
      wire,
      "artifacts",
      "readText",
      async (args): Promise<ArtifactResults["readText"]> =>
        await artifacts.readText(
          args.string("artifactId"),
          args.optionalInteger("version"),
        ),
      { unordered: true },
    ),

    op(
      wire,
      "artifacts",
      "readChunk",
      async (args): Promise<ArtifactResults["readChunk"]> =>
        await artifacts.readChunk(
          args.string("artifactId"),
          args.optionalInteger("version"),
          args.optionalInteger("offset") ?? 0,
        ),
      { unordered: true },
    ),

    op(
      wire,
      "artifacts",
      "createFromTemplate",
      async (args): Promise<ArtifactResults["createFromTemplate"]> => {
        const type = ARTIFACT_TEMPLATES.find(
          (item) => item === args.string("type"),
        );
        if (!type) throw new Refusal("bad_args", "Unknown artifact template");
        const starter = await artifactTemplate(
          type,
          args.optionalString("title"),
        );
        return artifacts.write({
          kind: "html",
          filename: "index.html",
          title: starter.title,
          bytes: Buffer.from(starter.html),
          capabilities: starter.capabilities,
          actor: USER_ACTOR,
          projectId: args.optionalString("projectId"),
        });
      },
    ),
    op(
      wire,
      "artifacts",
      "readSource",
      async (args) =>
        artifacts.readSource(
          args.string("artifactId"),
          args.integer("version"),
          args.string("path"),
        ),
      { unordered: true },
    ),
    op(
      wire,
      "artifacts",
      "resource",
      async (args) =>
        resourceChunk(
          artifacts,
          args.string("artifactId"),
          args.integer("version"),
          args.string("path"),
          args.optionalInteger("offset") ?? 0,
          args.optionalBoolean("module"),
        ),
      { unordered: true },
    ),

    op(wire, "artifacts", "versions", (args): ArtifactResults["versions"] => {
      const artifactId = args.string("artifactId");
      if (artifacts.get(artifactId) === undefined) {
        throw new Refusal("not_found", `no such artifact: ${artifactId}`, {
          artifactId,
        });
      }
      return { versions: artifacts.versions(artifactId) };
    }),

    op(
      wire,
      "artifacts",
      "create",
      async (args): Promise<ArtifactResults["create"]> => {
        const content = args.optionalString("content");
        const contentBase64 = args.optionalString("contentBase64");
        if (content !== undefined && contentBase64 !== undefined) {
          throw new Refusal(
            "bad_args",
            "provide either content or contentBase64, not both",
          );
        }
        if (content === undefined && contentBase64 === undefined) {
          throw new Refusal(
            "bad_args",
            "artifacts.create requires content or contentBase64",
          );
        }
        const rawKind = args.optionalString("kind");
        let kind: ArtifactKind | undefined;
        if (rawKind !== undefined) {
          if (!isArtifactKind(rawKind)) {
            throw new Refusal("bad_kind", `unknown artifact kind: ${rawKind}`);
          }
          kind = rawKind;
        }
        const maxBytes =
          kind !== undefined &&
          (kind === "markdown" ||
            kind === "html" ||
            kind === "mermaid" ||
            kind === "svg")
            ? MAX_TEXT_ARTIFACT_BYTES
            : MAX_BINARY_ARTIFACT_BYTES;
        if (contentBase64 !== undefined) {
          const maxBase64Len = Math.ceil(maxBytes / 3) * 4 + 4;
          if (contentBase64.length > maxBase64Len) {
            throw new Refusal(
              "artifact_too_large",
              `artifact exceeds maximum size (${fileSize(maxBytes)})`,
              { limit: maxBytes },
            );
          }
        } else if (Buffer.byteLength(content!, "utf8") > maxBytes) {
          throw new Refusal(
            "artifact_too_large",
            `artifact exceeds maximum size (${fileSize(maxBytes)})`,
            { limit: maxBytes },
          );
        }
        const bytes =
          contentBase64 !== undefined
            ? Buffer.from(contentBase64, "base64")
            : Buffer.from(content!, "utf8");
        const written = await artifacts.write({
          artifactId: args.optionalString("artifactId"),
          expectedVersion: args.optionalInteger("expectedVersion"),
          title: args.optionalString("title"),
          kind,
          filename: args.optionalString("filename"),
          contentType: args.optionalString("contentType"),
          bytes,
          summary: args.optionalString("summary"),
          actor: USER_ACTOR,
          projectId: args.optionalString("projectId") ?? null,
          taskId: args.optionalString("taskId") ?? null,
          conversationId: args.optionalString("conversationId") ?? null,
          messageId: args.optionalString("originMessageId") ?? null,
        });
        if (!written.unchanged && written.artifact.taskId !== null) {
          deps.recordTaskArtifact?.(written.artifact.taskId, USER_ACTOR, {
            artifactId: written.artifact.id,
            title: written.artifact.title,
            version: written.version.version,
            kind: written.artifact.kind,
            summary: written.version.summary,
          });
        }
        return {
          artifact: written.artifact,
          version: written.version,
          ...(written.unchanged ? { unchanged: true } : {}),
        };
      },
    ),

    op(
      wire,
      "artifacts",
      "createFromWidget",
      async (args): Promise<ArtifactResults["createFromWidget"]> => {
        const conversationId = args.string("conversationId");
        const messageId = args.string("messageId");
        const blockId = args.string("blockId");
        const requestedTitle = args.optionalString("title")?.trim();
        const fallbackCode = args.optionalString("fallbackCode");

        const conversation = deps.conversations.get(conversationId);
        if (conversation === undefined) {
          throw new Refusal(
            "unknown_conversation",
            `no conversation is ${conversationId}`,
            { id: conversationId },
          );
        }
        const message = deps.timeline.get(messageId);
        if (
          message === undefined ||
          message.conversationId !== conversationId
        ) {
          throw new Refusal("not_found", `no such message: ${messageId}`, {
            messageId,
          });
        }

        const fromActivity = extractWidgetFromActivity(message, blockId);
        const fromTranscript =
          fromActivity.code !== undefined
            ? fromActivity
            : extractWidgetFromSessionTranscript(
                store,
                conversationId,
                conversation.taskId,
                blockId,
              );
        const code =
          fromActivity.code ??
          fromTranscript.code ??
          (fallbackCode !== undefined && fallbackCode.trim() !== ""
            ? fallbackCode
            : undefined);
        if (code === undefined || code.trim() === "") {
          throw new Refusal(
            "widget_not_found",
            "could not find widget HTML code for this block",
            { blockId },
          );
        }

        const title =
          (requestedTitle !== undefined && requestedTitle !== ""
            ? requestedTitle
            : undefined) ??
          fromActivity.title ??
          fromTranscript.title ??
          "Interactive Widget";

        const project = deps.projects.get(conversation.projectId);
        const projectId =
          project !== undefined && project.kind === "project"
            ? project.id
            : null;

        const written = await artifacts.write({
          title,
          kind: "html",
          bytes: Buffer.from(code, "utf8"),
          summary: "Saved from widget",
          actor: USER_ACTOR,
          projectId,
          taskId: conversation.taskId ?? null,
          conversationId,
          messageId,
        });

        attachMessageArtifactRef(deps.timeline, messageId, {
          artifactId: written.artifact.id,
          title: written.artifact.title,
          kind: written.artifact.kind,
          version: written.version.version,
          filename: written.version.filename,
          size: written.version.size,
          summary: written.version.summary,
        });
        deps.conversationChanged?.(conversationId);

        if (written.artifact.taskId !== null) {
          deps.recordTaskArtifact?.(written.artifact.taskId, USER_ACTOR, {
            artifactId: written.artifact.id,
            title: written.artifact.title,
            version: written.version.version,
            kind: written.artifact.kind,
            summary: written.version.summary,
          });
        }

        return { artifact: written.artifact, version: written.version };
      },
    ),

    op(
      wire,
      "artifacts",
      "createFromMessage",
      async (args): Promise<ArtifactResults["createFromMessage"]> => {
        const conversationId = args.string("conversationId");
        const messageId = args.string("messageId");
        const requestedTitle = args.optionalString("title")?.trim();
        const rawKind = args.optionalString("kind") ?? "markdown";
        if (rawKind !== "markdown" && rawKind !== "mermaid") {
          throw new Refusal(
            "bad_kind",
            `createFromMessage supports "markdown" or "mermaid", not ${rawKind}`,
          );
        }
        const providedContent = args.optionalString("content");

        const conversation = deps.conversations.get(conversationId);
        if (conversation === undefined) {
          throw new Refusal(
            "unknown_conversation",
            `no conversation is ${conversationId}`,
            { id: conversationId },
          );
        }
        const message = deps.timeline.get(messageId);
        if (
          message === undefined ||
          message.conversationId !== conversationId
        ) {
          throw new Refusal("not_found", `no such message: ${messageId}`, {
            messageId,
          });
        }

        const content =
          providedContent !== undefined && providedContent.trim() !== ""
            ? providedContent
            : message.text;
        if (content.trim() === "") {
          throw new Refusal(
            "empty_content",
            "there is no text content to save as an artifact",
          );
        }

        const title =
          requestedTitle !== undefined && requestedTitle !== ""
            ? requestedTitle
            : deriveMessageTitle(content, rawKind);

        const project = deps.projects.get(conversation.projectId);
        const projectId =
          project !== undefined && project.kind === "project"
            ? project.id
            : null;

        const written = await artifacts.write({
          title,
          kind: rawKind,
          bytes: Buffer.from(content, "utf8"),
          summary:
            rawKind === "mermaid"
              ? "Saved diagram from message"
              : "Saved from message",
          actor: USER_ACTOR,
          projectId,
          taskId: conversation.taskId ?? null,
          conversationId,
          messageId,
        });

        attachMessageArtifactRef(deps.timeline, messageId, {
          artifactId: written.artifact.id,
          title: written.artifact.title,
          kind: written.artifact.kind,
          version: written.version.version,
          filename: written.version.filename,
          size: written.version.size,
          summary: written.version.summary,
        });
        deps.conversationChanged?.(conversationId);

        if (written.artifact.taskId !== null) {
          deps.recordTaskArtifact?.(written.artifact.taskId, USER_ACTOR, {
            artifactId: written.artifact.id,
            title: written.artifact.title,
            version: written.version.version,
            kind: written.artifact.kind,
            summary: written.version.summary,
          });
        }

        return { artifact: written.artifact, version: written.version };
      },
    ),

    op(
      wire,
      "artifacts",
      "updateMeta",
      (args): ArtifactResults["updateMeta"] => ({
        artifact: artifacts.updateMeta(args.string("artifactId"), {
          title: args.optionalString("title"),
          pinned: args.optionalBoolean("pinned"),
          archived: args.optionalBoolean("archived"),
        }),
      }),
    ),

    op(
      wire,
      "artifacts",
      "restoreVersion",
      async (args): Promise<ArtifactResults["restoreVersion"]> => {
        const result = await artifacts.restoreVersion(
          args.string("artifactId"),
          args.integer("version"),
          USER_ACTOR,
          args.optionalString("summary"),
        );
        if (!result.unchanged && result.artifact.taskId !== null) {
          deps.recordTaskArtifact?.(result.artifact.taskId, USER_ACTOR, {
            artifactId: result.artifact.id,
            title: result.artifact.title,
            version: result.version.version,
            kind: result.artifact.kind,
            summary: result.version.summary,
          });
        }
        return { artifact: result.artifact, version: result.version };
      },
    ),

    op(wire, "artifacts", "delete", (args): ArtifactResults["delete"] => ({
      deleted: artifacts.softDelete(args.string("artifactId")),
    })),

    op(wire, "artifacts", "restore", (args): ArtifactResults["restore"] => ({
      artifact: artifacts.restore(args.string("artifactId")),
    })),

    op(
      wire,
      "artifacts",
      "exportToWorkspace",
      async (args): Promise<ArtifactResults["exportToWorkspace"]> => {
        const artifactId = args.string("artifactId");
        const version = args.optionalInteger("version");
        const relPath = args.string("path");
        const overwrite = args.optionalBoolean("overwrite") === true;
        if (!validWorkspacePath(relPath)) {
          throw new Refusal("bad_path", "Invalid workspace path");
        }
        const target = parseWorkspaceTarget(
          args.raw("target") as WorkspaceTarget,
        );
        let owner = target.owner;
        let directoryId = target.directoryId;
        if (typeof owner !== "string") {
          const conv = deps.conversations.get(owner.conversationId);
          if (conv !== undefined) {
            const linkedTaskId = conv.taskId ?? conv.workspaceTaskId;
            if (linkedTaskId !== undefined) {
              owner = linkedTaskId;
              directoryId = directoryId ?? conv.workspaceDirectoryId;
            }
          }
        }
        const { bytes } = await artifacts.readBytes(artifactId, version);
        const checkout = await deps.workspaceWhere(owner, directoryId);
        if (checkout.local) {
          return await writeLocalArtifact(
            checkout.path,
            relPath,
            bytes,
            overwrite,
          );
        }
        if (checkout.machine.artifactWriteWorkspace === undefined) {
          throw new Refusal(
            "unsupported",
            "This workspace machine does not support artifact export",
          );
        }
        return await checkout.machine.artifactWriteWorkspace({
          root: checkout.path,
          path: relPath,
          dataBase64: bytes.toString("base64"),
          overwrite,
        });
      },
    ),

    op(
      wire,
      "artifacts",
      "diff",
      async (args): Promise<ArtifactResults["diff"]> =>
        await artifacts.diff(
          args.string("artifactId"),
          args.integer("fromVersion"),
          args.integer("toVersion"),
        ),
      { unordered: true },
    ),

    op(
      wire,
      "artifacts",
      "kvGet",
      async (args): Promise<ArtifactResults["kvGet"]> =>
        await artifacts.kvGet(args.string("artifactId"), args.string("key")),
      { unordered: true },
    ),

    op(
      wire,
      "artifacts",
      "kvSet",
      async (args): Promise<ArtifactResults["kvSet"]> => {
        const artifactId = args.string("artifactId");
        checkKvRate(artifactId);
        return await artifacts.kvSet(
          artifactId,
          args.string("key"),
          args.raw("value"),
          args.optionalInteger("expectedVersion"),
        );
      },
    ),

    op(
      wire,
      "artifacts",
      "kvDelete",
      async (args): Promise<ArtifactResults["kvDelete"]> => {
        const artifactId = args.string("artifactId");
        checkKvRate(artifactId);
        return await artifacts.kvDelete(
          artifactId,
          args.string("key"),
          args.optionalInteger("expectedVersion"),
        );
      },
    ),

    op(
      wire,
      "artifacts",
      "kvClear",
      async (args): Promise<ArtifactResults["kvClear"]> => {
        const artifactId = args.string("artifactId");
        checkKvRate(artifactId);
        return await artifacts.kvClear(
          artifactId,
          args.optionalInteger("expectedVersion"),
        );
      },
    ),

    op(
      wire,
      "artifacts",
      "kvList",
      async (args): Promise<ArtifactResults["kvList"]> =>
        await artifacts.kvList(args.string("artifactId")),
      { unordered: true },
    ),
  ];

  return () => {
    for (const off of offs.reverse()) off();
  };
}
