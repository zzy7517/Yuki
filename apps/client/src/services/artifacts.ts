/**
 * Client-side artifact transport (direct HTTP or Relay chunked wire reads), export/download
 * helpers, image URL caching, and in-memory annotation draft tracking for auto-upgrade safety.
 */
import type {
  ArtifactDetail,
  ArtifactKind,
  ArtifactReadChunkResult,
  ArtifactSummary,
} from "@yuki/client-contracts";
import { isPictureType, stateTargets } from "@yuki/client-contracts";
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  platform,
  signal,
  untracked,
  type Signal,
} from "nsh";
import { startProgress } from "../components/progress-notification";
import { showToast } from "../components/toast";
import { uiText } from "../i18n";
import type { ViewedPicture } from "../components/picture-viewer";
import { AUTHED_GET_TIMEOUTS, authedGet } from "./authed-fetch";
import { getLru, setLru } from "./bounded-lru";
import { canSaveFiles, createFileSaver } from "./file-saver";
import { follow, type HostAddress, type useHost } from "./host";
import { hostIdentity } from "./host-storage-key";
import { fileSize } from "./pictures";
import { problemText } from "./problem-text";

type ClientHost = ReturnType<typeof useHost>;

/** Request to open or focus an artifact in the central tab workspace. */
export interface OpenArtifactInput {
  artifactId: string;
  title?: string | undefined;
  kind?: ArtifactKind | undefined;
  version?: number | undefined;
  mode?: "preview" | "source" | "diff" | undefined;
  diffFromVersion?: number | undefined;
}

/** Build the authenticated host HTTP path for an immutable artifact version. */
export function artifactDownloadPath(
  artifactId: string,
  version: number,
  filename: string,
): string {
  const safeName = filename.trim() || "artifact";
  return `/artifacts/${encodeURIComponent(artifactId)}/v${String(version)}/${encodeURIComponent(safeName)}`;
}

/** Human-readable localized label for an `ArtifactKind`. */
export function artifactKindLabel(kind: ArtifactKind): string {
  switch (kind) {
    case "markdown":
      return uiText("artifactKindMarkdown");
    case "html":
      return uiText("artifactKindHtml");
    case "mermaid":
      return uiText("artifactKindMermaid");
    case "svg":
      return uiText("artifactKindSvg");
    case "image":
      return uiText("artifactKindImage");
    case "file":
      return uiText("artifactKindFile");
  }
}

function createAbortError(abortSignal: AbortSignal): Error {
  const reason: unknown = abortSignal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(
    typeof reason === "string" && reason !== "" ? reason : "Aborted",
  );
  err.name = "AbortError";
  return err;
}

function awaitWithAbort<T>(
  work: Promise<T>,
  abortSignal?: AbortSignal,
): Promise<T> {
  if (abortSignal === undefined) return work;
  if (abortSignal.aborted) return Promise.reject(createAbortError(abortSignal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(abortSignal));
    abortSignal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        abortSignal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        abortSignal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function readResponseBytes(
  response: Response,
  onProgress?: (fraction: number) => void,
): Promise<Uint8Array> {
  const lengthHeader = response.headers.get("content-length");
  const total = lengthHeader ? Number(lengthHeader) : 0;
  const reader =
    total > 0 && Number.isFinite(total) && response.body?.getReader
      ? response.body.getReader()
      : undefined;
  if (!reader) return new Uint8Array(await response.arrayBuffer());
  const chunks: Uint8Array[] = [];
  let received = 0;
  onProgress?.(0);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      received += value.byteLength;
      onProgress?.(Math.min(1, received / total));
    }
  }
  const bytes = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Fetch an artifact version over the encrypted Wire channel via chunked `artifacts.readChunk`
 * calls (384 KiB chunks), mirroring `readAttachmentOverWire`.
 */
export async function readArtifactOverWire(
  readChunk: (args: {
    artifactId: string;
    version?: number;
    offset?: number;
  }) => Promise<ArtifactReadChunkResult>,
  input: { artifactId: string; version?: number },
  onProgress?: (fraction: number) => void,
  abortSignal?: AbortSignal,
): Promise<{ contentType: string; name: string; bytes: Uint8Array }> {
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let totalSize = 0;
  let contentType = "application/octet-stream";
  let name = "artifact";

  for (;;) {
    if (abortSignal?.aborted) throw createAbortError(abortSignal);
    const part = await awaitWithAbort(
      readChunk({
        artifactId: input.artifactId,
        ...(input.version !== undefined ? { version: input.version } : {}),
        offset,
      }),
      abortSignal,
    );
    if (abortSignal?.aborted) throw createAbortError(abortSignal);
    contentType = part.contentType;
    name = part.name;
    totalSize = part.size;
    if (part.data.length > 0) {
      const binary = atob(part.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      chunks.push(bytes);
      offset += bytes.byteLength;
    }
    if (totalSize > 0) {
      onProgress?.(Math.min(1, offset / totalSize));
    }
    if (part.done) break;
    if (part.data.length === 0) {
      throw new Error(
        `Unexpected empty chunk for artifact ${input.artifactId} at offset ${offset}`,
      );
    }
  }

  const combined = new Uint8Array(offset);
  let pos = 0;
  for (const chunk of chunks) {
    combined.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return { contentType, name, bytes: combined };
}

/**
 * Read raw bytes for an artifact version:
 * - Over Relay: chunked Wire RPC (`artifacts.readChunk`), failing fast if unsupported.
 * - Direct connection: authenticated HTTP `GET /artifacts/<id>/v<N>/<name>`.
 */
export async function readArtifactBytes(
  host: Pick<ClientHost, "address" | "can" | "call">,
  artifactId: string,
  version: number,
  filename: string,
  abortSignal?: AbortSignal,
  onProgress?: (fraction: number) => void,
): Promise<{ bytes: Uint8Array; contentType: string; name: string }> {
  const address = host.address();
  if (!address) {
    throw new Error(uiText("connectHostFirst"));
  }
  if (address.relay) {
    if (!host.can("artifacts.readChunk")) {
      throw new Error("Relay artifact reads require artifacts.readChunk");
    }
    return readArtifactOverWire(
      (args) => host.call("artifacts", "readChunk", args),
      { artifactId, version },
      onProgress,
      abortSignal,
    );
  }
  const path = artifactDownloadPath(artifactId, version, filename);
  const response = await authedGet(address, path, {
    signal: abortSignal ?? AbortSignal.timeout(AUTHED_GET_TIMEOUTS.attachment),
  });
  if (!response.ok) {
    throw new Error(`${filename || artifactId}: ${response.status}`);
  }
  const bytes = await readResponseBytes(response, onProgress);
  const contentType =
    response.headers.get("content-type") ?? "application/octet-stream";
  return { bytes, contentType, name: filename || "artifact" };
}

function savedArtifactName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\p{Cc}]/gu, "-").trim();
  return cleaned.replace(/^\.+/, "") || "artifact";
}

/**
 * Download an artifact version to local storage / browser downloads with progress notification.
 */
export async function downloadArtifactFile(
  host: Pick<ClientHost, "address" | "can" | "call">,
  saver: ReturnType<typeof createFileSaver>,
  input: {
    artifactId: string;
    version: number;
    filename: string;
    contentType?: string;
  },
): Promise<void> {
  if (!canSaveFiles()) {
    showToast({ title: uiText("fileSaveUnavailable") });
    return;
  }
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    AUTHED_GET_TIMEOUTS.attachment,
  );
  const displayName = input.filename || `artifact-v${input.version}`;
  const progress = startProgress({
    id: `artifact-${input.artifactId}-v${input.version}`,
    icon: "download",
    title: uiText("download"),
    detail: displayName,
    onCancel: () => controller.abort(),
  });
  try {
    const fetched = await readArtifactBytes(
      host,
      input.artifactId,
      input.version,
      displayName,
      controller.signal,
      (fraction) => progress.update({ progress: fraction }),
    );
    if (controller.signal.aborted) {
      progress.dismiss();
      return;
    }
    await saver.save(
      fetched.bytes,
      savedArtifactName(fetched.name || displayName),
      input.contentType || fetched.contentType || "application/octet-stream",
      controller.signal,
    );
    if (controller.signal.aborted) {
      progress.dismiss();
      return;
    }
    const saved = saver.savedPath();
    progress.complete({
      title: uiText("fileSaved", { name: displayName }),
      detail: saved || displayName,
      onOpen: saved
        ? () =>
            void Clipboard.writeText(saved)
              .then(() => showToast({ title: uiText("copied") }))
              .catch(() => {})
        : undefined,
      showWhenQuick: Boolean(saved),
    });
  } catch (error) {
    if (controller.signal.aborted) {
      progress.dismiss();
    } else {
      progress.fail({
        title: uiText("fileSaveFailed", { name: displayName }),
        detail: problemText(error),
        onRetry: () => void downloadArtifactFile(host, saver, input),
      });
    }
  } finally {
    clearTimeout(timeout);
  }
}

/* ----------------------------------------------------- artifact KV & list */

/** Whether `host` supports clearing an artifact's KV store (atomic or sequential fallback). */
export function canClearArtifactKv(host: Pick<ClientHost, "can">): boolean {
  return (
    host.can("artifacts.kvClear") ||
    (host.can("artifacts.kvList") && host.can("artifacts.kvDelete"))
  );
}

/**
 * Clear all saved KV entries for `artifactId`: uses atomic `artifacts.kvClear` when supported,
 * falling back to sequential `kvList` + `kvDelete` on older hosts.
 */
export async function clearArtifactKv(
  host: Pick<ClientHost, "can" | "call">,
  artifactId: string,
  expectedVersion?: number,
): Promise<void> {
  const target =
    expectedVersion === undefined
      ? { artifactId }
      : { artifactId, expectedVersion };
  if (host.can("artifacts.kvClear")) {
    await host.call("artifacts", "kvClear", target);
    return;
  }
  if (!host.can("artifacts.kvList") || !host.can("artifacts.kvDelete")) {
    throw new Error("KV storage is unavailable");
  }
  const listed = await host.call("artifacts", "kvList", { artifactId });
  for (const key of Object.keys(listed.entries)) {
    await host.call("artifacts", "kvDelete", { ...target, key });
  }
}

const LIVE_ARTIFACTS_LIMIT = 200;

/**
 * Whether `host` holds an actively subscribed live snapshot (`version > 0`) for `targetName`,
 * as opposed to an unsubscribed `hello` eager snapshot (`version === 0`) or absent target.
 */
export function hasLiveTarget(
  host: Pick<ClientHost, "state">,
  targetName: string,
): boolean {
  const target = host.state().targets[targetName];
  return target !== undefined && target.version > 0;
}

/**
 * Whether `host` holds an actively subscribed live `"artifacts"` snapshot (`version > 0`),
 * as opposed to a static `hello` eager snapshot (`version === 0`) that receives no incremental
 * updates until a subscriber follows `"artifacts"`.
 */
export function hasLiveArtifactsList(host: Pick<ClientHost, "state">): boolean {
  return hasLiveTarget(host, "artifacts");
}

/**
 * Determine whether an artifact referenced on a timeline message should render in the muted
 * "Artifact deleted" state.
 *
 * - Authoritative per-artifact subscription (`artifacts.<id>` with `version > 0`):
 *   `meta === null` or `meta.archivedAt !== null` => deleted; otherwise alive (`false`).
 * - Authoritative live `"artifacts"` list (`version > 0`, `< 200` items so not truncated):
 *   missing or `archivedAt !== null` => deleted.
 * - Unsubscribed `hello` eager snapshot (`version === 0`): never infer deletion from absence,
 *   so newly created artifacts never falsely show "Artifact deleted" before live subscription.
 */
export function isArtifactDeleted(
  host: Pick<ClientHost, "state" | "section">,
  artifactId: string,
): boolean {
  const targetName = stateTargets.artifact(artifactId);
  if (hasLiveTarget(host, targetName)) {
    const subscribedMeta = host.section<ArtifactDetail | null>(
      targetName,
      "meta",
    );
    if (subscribedMeta === null) return true;
    if (subscribedMeta !== undefined) {
      return subscribedMeta.archivedAt !== null;
    }
  }
  const liveList = host.section<ArtifactSummary[]>("artifacts", "list");
  if (liveList !== undefined) {
    const entry = liveList.find((item) => item.id === artifactId);
    if (entry !== undefined) {
      return entry.archivedAt !== null;
    }
    if (hasLiveArtifactsList(host) && liveList.length < LIVE_ARTIFACTS_LIMIT) {
      return true;
    }
  }
  return false;
}

export interface ArtifactsListScope {
  taskId?: string | undefined;
  conversationId?: string | undefined;
  projectId?: string | undefined;
}

export interface UseArtifactsListOptions {
  /** Reactive scope filter (task, conversation, or project). */
  scope?: () => ArtifactsListScope | undefined;
  /** Maximum rows requested when issuing an RPC fallback. */
  limit?: number;
  /** Subscribe to the live `"artifacts"` state target (default `true`). */
  subscribe?: boolean;
  /** Fetch automatically on mount / scope change when live state is absent or truncated (default `true`). */
  eager?: boolean;
}

function matchesArtifactScope(
  item: ArtifactSummary,
  scope: ArtifactsListScope | undefined,
): boolean {
  if (!scope) return true;
  if (scope.taskId && item.taskId !== scope.taskId) return false;
  if (scope.conversationId && item.conversationId !== scope.conversationId) {
    return false;
  }
  if (scope.projectId && item.projectId !== scope.projectId) return false;
  return true;
}

function hasArtifactScope(scope: ArtifactsListScope | undefined): boolean {
  return Boolean(scope?.taskId || scope?.conversationId || scope?.projectId);
}

/**
 * Count active (non-archived) artifacts matching `scope` from the host's `"artifacts"` list.
 * Pure reactive read — avoids duplicate `useArtifactsList` RPCs, signals, and sorting when
 * a header toggle or tab badge only needs the live count.
 */
export function countScopedArtifacts(
  host: Pick<ClientHost, "can" | "section">,
  scope: ArtifactsListScope,
): number {
  if (!host.can("artifacts.list")) return 0;
  const list = host.section<ArtifactSummary[]>("artifacts", "list");
  if (list === undefined) return 0;
  let count = 0;
  for (const item of list) {
    if (item.archivedAt === null && matchesArtifactScope(item, scope)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Unified reactive artifact list hook for global, scoped, and mention-autocomplete consumers.
 *
 * Distinguishes actively subscribed live state (`version > 0`, where `[]` after deleting the
 * last artifact is authoritative and never falls back to stale `fetched()`) from unsubscribed
 * `hello` snapshots (`version === 0`) or absent targets. Filters `archivedAt === null` and
 * sorts `pinned DESC, updatedAt DESC`.
 */
export function useArtifactsList(
  host: Pick<ClientHost, "can" | "call" | "section" | "state">,
  options: UseArtifactsListOptions = {},
) {
  const subscribe = options.subscribe ?? true;
  const eager = options.eager ?? true;
  if (subscribe) {
    follow(() => (host.can("artifacts.list") ? "artifacts" : undefined));
  }

  const fetched = signal<ArtifactSummary[] | undefined>(undefined);
  const loading = signal(false);
  const error = signal("");
  let alive = true;
  let requestSeq = 0;
  cleanup(() => {
    alive = false;
  });

  const seenLiveIds = new Set<string>();
  const removedLiveIds = signal<Set<string>>(new Set());
  const liveList = () => host.section<ArtifactSummary[]>("artifacts", "list");
  const isLiveSubscribed = () => hasLiveArtifactsList(host);

  effect(() => {
    if (!isLiveSubscribed()) return;
    const live = liveList();
    if (live === undefined) return;
    const currentIds = new Set(
      live.filter((item) => item.archivedAt === null).map((item) => item.id),
    );
    const prevRemoved = untracked(() => removedLiveIds());
    let changed = false;
    const nextRemoved = new Set(prevRemoved);
    for (const id of seenLiveIds) {
      if (!currentIds.has(id) && !nextRemoved.has(id)) {
        nextRemoved.add(id);
        changed = true;
      }
    }
    for (const id of currentIds) {
      seenLiveIds.add(id);
      if (nextRemoved.delete(id)) changed = true;
    }
    if (changed) removedLiveIds.set(nextRemoved);
  });

  async function refresh(): Promise<void> {
    if (!host.can("artifacts.list")) return;
    const scope = options.scope?.();
    const mine = ++requestSeq;
    loading.set(true);
    error.set("");
    try {
      const result = await host.call("artifacts", "list", {
        ...(scope?.taskId ? { taskId: scope.taskId } : {}),
        ...(scope?.conversationId
          ? { conversationId: scope.conversationId }
          : {}),
        ...(scope?.projectId ? { projectId: scope.projectId } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      });
      if (alive && mine === requestSeq) {
        fetched.set(result.artifacts);
      }
    } catch (err) {
      if (alive && mine === requestSeq) {
        error.set(problemText(err));
      }
    } finally {
      if (alive && mine === requestSeq) {
        loading.set(false);
      }
    }
  }

  /** Lazy demand-fetch (used by composer `@` menu): skips RPC only when a live subscribed
   * list is present (not a stale `hello` snapshot), and never permanently locks out future
   * fetches when an earlier fetch returned empty. */
  function request(): void {
    if (!host.can("artifacts.list")) return;
    if (untracked(() => isLiveSubscribed() && liveList() !== undefined)) return;
    if (untracked(() => loading())) return;
    const existing = untracked(() => fetched());
    if (existing !== undefined && existing.length > 0) return;
    void refresh();
  }

  if (eager) {
    effect(() => {
      if (!host.can("artifacts.list")) return;
      const scope = options.scope?.();
      const scoped = hasArtifactScope(scope);
      const live = untracked(() => liveList());
      if (
        untracked(() => isLiveSubscribed()) &&
        live !== undefined &&
        (!scoped || live.length < LIVE_ARTIFACTS_LIMIT)
      ) {
        return;
      }
      void refresh();
    });
  }

  const items = computed((): ArtifactSummary[] => {
    const scope = options.scope?.();
    const scoped = hasArtifactScope(scope);
    const live = liveList();
    const liveReady = isLiveSubscribed() && live !== undefined;
    let list: ArtifactSummary[];
    if (liveReady && (!scoped || live.length < LIVE_ARTIFACTS_LIMIT)) {
      list = live;
    } else if (liveReady && scoped) {
      const removed = removedLiveIds();
      const byId = new Map<string, ArtifactSummary>();
      for (const item of fetched() ?? []) {
        if (!removed.has(item.id)) byId.set(item.id, item);
      }
      for (const item of live) {
        if (matchesArtifactScope(item, scope)) byId.set(item.id, item);
      }
      list = [...byId.values()];
    } else {
      list = fetched() ?? live ?? [];
    }
    return list
      .filter(
        (item) => item.archivedAt === null && matchesArtifactScope(item, scope),
      )
      .sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt,
      );
  });

  return { items, loading, error, refresh, request, liveList };
}

/* ----------------------------------------------------- artifact image cache */

interface PictureCacheEntry {
  state: Signal<{ src?: string; failed?: boolean }>;
  request?: Promise<string>;
}

const MAX_PICTURE_ENTRIES = 24;
const pictureEntries = new Map<string, PictureCacheEntry>();

function revokePictureEntry(entry: PictureCacheEntry) {
  const src = untracked(() => entry.state().src);
  if (src?.startsWith("blob:")) URL.revokeObjectURL(src);
}

function pictureKeyOf(
  address: HostAddress,
  artifactId: string,
  version: number,
): string {
  return `${hostIdentity(address) ?? address.origin} ${artifactId} v${version}`;
}

function pictureEntryOf(key: string): PictureCacheEntry {
  let entry = getLru(pictureEntries, key);
  if (!entry) {
    entry = { state: signal<{ src?: string; failed?: boolean }>({}) };
    setLru(pictureEntries, key, entry, MAX_PICTURE_ENTRIES, revokePictureEntry);
  }
  return entry;
}

function bytesToImageUrl(bytes: Uint8Array, type: string): string {
  if (platform.os === "web") {
    return URL.createObjectURL(new Blob([bytes], { type }));
  }
  return `data:${type};base64,${Buffer.from(bytes).toString("base64")}`;
}

/**
 * Create a cached `ViewedPicture` handle for an image artifact version, loading over HTTP or
 * Relay chunked transfer on demand.
 */
export function artifactPictureOf(
  host: Pick<ClientHost, "address" | "can" | "call">,
  input: {
    artifactId: string;
    version: number;
    filename: string;
    size: number;
    contentType?: string;
  },
): ViewedPicture & { load: () => void } {
  const getState = () => {
    const address = host.address();
    if (!address) return {};
    return pictureEntryOf(
      pictureKeyOf(address, input.artifactId, input.version),
    ).state();
  };
  const load = () => {
    const address = host.address();
    if (!address) return;
    const key = pictureKeyOf(address, input.artifactId, input.version);
    const entry = pictureEntryOf(key);
    if (entry.request) return;
    entry.state.set({});
    const work = readArtifactBytes(
      host,
      input.artifactId,
      input.version,
      input.filename,
      AbortSignal.timeout(AUTHED_GET_TIMEOUTS.picture),
    ).then(({ bytes, contentType }) => {
      const mime = (contentType || input.contentType || "image/png").split(
        ";",
      )[0];
      if (!isPictureType(mime)) {
        throw new Error(`${input.filename}: not a picture`);
      }
      return bytesToImageUrl(bytes, mime!);
    });
    entry.request = work;
    work.then(
      (src) => {
        if (pictureEntries.get(key) === entry) entry.state.set({ src });
        else if (src.startsWith("blob:")) URL.revokeObjectURL(src);
      },
      () => {
        entry.request = undefined;
        entry.state.set({ failed: true });
      },
    );
  };
  return {
    key: `artifact:${input.artifactId}:v${input.version}`,
    caption: `${input.filename} · ${fileSize(input.size)}`,
    src: () => getState().src,
    failed: () => getState().failed === true,
    load,
  };
}

/* --------------------------------------------- unsent artifact draft guard */

interface ArtifactDraftRegistry {
  entries: Map<string, () => boolean>;
  version: Signal<number>;
}

const artifactDraftStores = new WeakMap<object, ArtifactDraftRegistry>();

function draftStoreOf(host: object): ArtifactDraftRegistry {
  let store = artifactDraftStores.get(host);
  if (!store) {
    store = {
      entries: new Map(),
      version: signal(0),
    };
    artifactDraftStores.set(host, store);
  }
  return store;
}

/**
 * Register (or update) an in-memory artifact annotation draft predicate for `host` so
 * auto-updates and native restarts wait until unsent artifact feedback is sent or discarded.
 * Returns a disposer that removes the entry.
 */
export function registerArtifactDraft(
  host: object,
  key: string,
  isDirty: () => boolean,
): () => void {
  const store = draftStoreOf(host);
  store.entries.set(key, isDirty);
  store.version.update((n) => n + 1);
  return () => {
    if (store.entries.get(key) === isDirty) {
      store.entries.delete(key);
      store.version.update((n) => n + 1);
    }
  };
}

/** Notify reactive readers when an already-registered artifact draft changes dirty state. */
export function touchArtifactDrafts(host: object): void {
  draftStoreOf(host).version.update((n) => n + 1);
}

/** Whether `host` currently has any unsent artifact annotation drafts. */
export function hasArtifactDrafts(host: object): boolean {
  const store = draftStoreOf(host);
  store.version();
  for (const isDirty of store.entries.values()) {
    if (isDirty()) return true;
  }
  return false;
}
