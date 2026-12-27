/**
 * Reactive state, live subscriptions, keyed content loading, diff adapter, mutations, and
 * auto-upgrade draft protection for `ArtifactViewer`.
 */
import {
  type ArtifactAnchor,
  type ArtifactDetail,
  type ArtifactReadTextResult,
  type ArtifactVersionView,
  type WorkspaceDiffView,
  type WorkspaceTarget,
  stateTargets,
} from "@yuki/client-contracts";

import { WireError } from "@yuki/client-transport";
import { cleanup, computed, effect, signal, untracked } from "nsh";
import { showToast, undoMs } from "../../components/toast";
import { uiText } from "../../i18n";
import {
  artifactPictureOf,
  canClearArtifactKv,
  clearArtifactKv,
  hasLiveTarget,
  registerArtifactDraft,
  touchArtifactDrafts,
} from "../../services/artifacts";
import { follow, useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import {
  formatArtifactAnnotation,
  resolveArtifactAnnotationAccess,
  splitMarkdownBlocks,
} from "./artifact-annotation";
import type { SvgBackgroundMode } from "./widgets/artifact-webview";
import {
  defaultAnchorInDiff,
  resolveDiffSelection,
  type DiffLinePointer,
  type DiffSelection,
} from "./workspace-annotation";
import type { DiffState } from "./workspace-diff";
import type { WorkspacePlaceKind } from "./workspace-state";

export type ViewMode = "preview" | "source" | "diff";

export interface ArtifactAnnotationDraft {
  anchor?: ArtifactAnchor | undefined;
  annotatedVersion: number;
  startLine: number;
  endLine: number;
  snippet: string;
  feedback: string;
  diffSelection?: DiffSelection | undefined;
}

export interface ArtifactViewerProps {
  artifactId: string;
  initialVersion?: number | undefined;
  initialMode?: ViewMode | undefined;
  initialDiffFrom?: number | undefined;
  initialTitle?: string | undefined;
  jumpSeq?: () => number;
  active?: () => boolean;
  conversationId?: string | undefined;
  taskId?: string | undefined;
  workspaceTarget?: WorkspaceTarget | undefined;
  onBack?: (() => void) | undefined;
  compactHeader?: boolean | undefined;
  onDraftChange?: (dirty: boolean) => void;
  onDiscardRegister?: (discard: () => void) => void;
  onDeleted?: () => void;
  onDraftPrompt?: (text: string) => void;
}

export function createArtifactViewerState(props: ArtifactViewerProps) {
  const host = useHost();

  follow(() => stateTargets.artifact(props.artifactId));

  const targetName = (): `artifacts.${string}` =>
    stateTargets.artifact(props.artifactId);
  const targetLive = (): boolean => hasLiveTarget(host, targetName());
  const liveMeta = (): ArtifactDetail | null | undefined =>
    targetLive()
      ? host.section<ArtifactDetail | null>(targetName(), "meta")
      : undefined;
  const liveVersions = (): ArtifactVersionView[] =>
    targetLive()
      ? (host.section<ArtifactVersionView[]>(targetName(), "versions") ?? [])
      : [];

  const fetchedDetail = signal<ArtifactDetail | undefined>();
  const loadError = signal<string>("");
  const loadingDetail = signal(false);

  const detail = computed((): ArtifactDetail | undefined => {
    const meta = liveMeta();
    if (meta === null) {
      return undefined;
    }
    if (meta !== undefined) {
      const versions = liveVersions();
      return {
        ...meta,
        versions: versions.length > 0 ? versions : meta.versions,
      };
    }
    return fetchedDetail();
  });

  const isDeleted = computed(
    () => liveMeta() === null || detail()?.archivedAt != null,
  );

  const versions = computed((): ArtifactVersionView[] => {
    const d = detail();
    if (!d) {
      return [];
    }
    return [...d.versions].sort((a, b) => b.version - a.version);
  });

  const pinnedVersion = signal<number | undefined>(props.initialVersion);
  const mode = signal<ViewMode>(props.initialMode ?? "preview");
  const diffFrom = signal<number | undefined>(props.initialDiffFrom);
  const svgBg = signal<SvgBackgroundMode>("light");
  const imageActual = signal(false);
  const lightboxIndex = signal<number | undefined>();
  const webReload = signal(0);

  // Text content state
  const textData = signal<ArtifactReadTextResult | undefined>();
  const textLoading = signal(false);
  const textError = signal("");

  // Diff state
  const diffData = signal<WorkspaceDiffView | undefined>();
  const diffLoading = signal(false);
  const diffError = signal("");
  const diffSplit = signal(true);
  const diffWrap = signal(false);
  const diffChange = signal(0);
  const diffPlaces = new Map<WorkspacePlaceKind, number>();
  const diffAnchor = signal<DiffLinePointer | undefined>();

  // Annotation state
  const annotation = signal<ArtifactAnnotationDraft | undefined>();
  const annotating = signal(false);
  const delivery = signal<"steer" | "queue">("steer");
  const sending = signal(false);
  const sendError = signal("");

  // Export to workspace dialog state
  const exportOpen = signal(false);
  const exportPath = signal("");
  const exporting = signal(false);
  const exportError = signal("");
  const exportOverwritePath = signal<string | undefined>();

  // Keep activeVersion controlled solely by pinnedVersion / latest so an open
  // annotation draft never blocks explicit version switches, View latest, or Compare.
  const activeVersion = computed((): number => {
    const latest = detail()?.currentVersion ?? props.initialVersion ?? 1;
    const chosen = pinnedVersion();
    return chosen !== undefined ? chosen : latest;
  });

  const activeVersionEntry = computed((): ArtifactVersionView | undefined => {
    const v = activeVersion();
    return versions().find((entry) => entry.version === v) ?? versions()[0];
  });

  const latestVersion = computed(
    () => detail()?.currentVersion ?? activeVersion(),
  );
  const hasNewerVersion = computed(() => latestVersion() > activeVersion());

  const title = (): string =>
    detail()?.title ?? props.initialTitle ?? props.artifactId;
  const kind = (): "file" | "image" | "markdown" | "html" | "mermaid" | "svg" =>
    detail()?.kind ?? "file";
  const filename = (): string =>
    activeVersionEntry()?.filename ??
    detail()?.filename ??
    `${props.artifactId}.txt`;

  // Sync external tab jumps (including explicitly unpinning when version is undefined).
  let lastJump = untracked(() => props.jumpSeq?.() ?? 0);
  effect(() => {
    const seq = props.jumpSeq?.() ?? 0;
    if (seq === lastJump) {
      return;
    }
    lastJump = seq;
    pinnedVersion.set(props.initialVersion);
    if (props.initialMode !== undefined) {
      mode.set(props.initialMode);
    }
    if (props.initialDiffFrom !== undefined) {
      diffFrom.set(props.initialDiffFrom);
    }
  });

  // Register unsent annotation draft with auto-upgrade protection & parent tab hooks.
  const hasUnsentDraft = (): boolean =>
    (annotation()?.feedback.trim() ?? "") !== "";
  const draftKey = `artifact-tab:${props.artifactId}:${crypto.randomUUID()}`;
  const unregisterDraft = registerArtifactDraft(host, draftKey, hasUnsentDraft);
  cleanup(unregisterDraft);
  effect(() => {
    const dirty = hasUnsentDraft();
    touchArtifactDrafts(host);
    props.onDraftChange?.(dirty);
  });
  props.onDiscardRegister?.(() => {
    annotation.set(undefined);
    sendError.set("");
  });

  let alive = true;
  cleanup(() => {
    alive = false;
  });

  let detailRequestSeq = 0;
  async function fetchDetail(force = false): Promise<void> {
    if (!host.can("artifacts.get")) {
      return;
    }
    if (!force && untracked(() => liveMeta() !== undefined)) {
      return;
    }
    const req = ++detailRequestSeq;
    loadingDetail.set(true);
    loadError.set("");
    try {
      const result = await host.call("artifacts", "get", {
        artifactId: props.artifactId,
      });
      if (alive && req === detailRequestSeq) {
        fetchedDetail.set(result.artifact);
      }
    } catch (error) {
      if (alive && req === detailRequestSeq) {
        loadError.set(problemText(error));
      }
    } finally {
      if (alive && req === detailRequestSeq) {
        loadingDetail.set(false);
      }
    }
  }

  effect(() => {
    props.artifactId;
    if (untracked(() => liveMeta() !== undefined)) {
      return;
    }
    void fetchDetail();
  });

  // Key text loading on a primitive string so metadata pushes (e.g. Pin) do not reload
  // or tear down mounted preview/source views.
  const textLoadKey = computed(() => {
    const d = detail();
    return d && d.kind !== "image"
      ? `${props.artifactId}:${activeVersion()}`
      : "";
  });

  let textRequestSeq = 0;
  async function loadText(version: number, force = false): Promise<void> {
    if (!host.can("artifacts.readText")) {
      return;
    }
    const current = untracked(() => textData());
    if (
      !force &&
      current !== undefined &&
      current.artifactId === props.artifactId &&
      current.version === version
    ) {
      return;
    }
    const req = ++textRequestSeq;
    textLoading.set(true);
    textError.set("");
    try {
      const result = await host.call("artifacts", "readText", {
        artifactId: props.artifactId,
        version,
      });
      if (alive && req === textRequestSeq) {
        textData.set(result);
      }
    } catch (error) {
      if (alive && req === textRequestSeq) {
        textError.set(problemText(error));
      }
    } finally {
      if (alive && req === textRequestSeq) {
        textLoading.set(false);
      }
    }
  }

  effect(() => {
    if (!textLoadKey()) {
      return;
    }
    const version = untracked(() => activeVersion());
    void loadText(version);
  });

  // Pure image handle; trigger loading from an effect keyed on (image, artifactId, activeVersion).
  const picture = computed(() => {
    const d = detail();
    const ver = activeVersionEntry();
    return artifactPictureOf(host, {
      artifactId: props.artifactId,
      version: activeVersion(),
      filename: ver?.filename ?? d?.filename ?? "image.png",
      size: ver?.size ?? d?.size ?? 0,
      contentType: ver?.contentType ?? d?.contentType,
    });
  });

  const imageLoadKey = computed(() => {
    const d = detail();
    return d && d.kind === "image"
      ? `${props.artifactId}:${activeVersion()}`
      : "";
  });

  effect(() => {
    if (!imageLoadKey()) {
      return;
    }
    untracked(() => {
      picture().load();
    });
  });

  // Diff version resolution and keyed fetch
  const effectiveDiffFrom = computed(() => {
    const toV = activeVersion();
    const chosen = diffFrom();
    if (chosen !== undefined && chosen !== toV) {
      return chosen;
    }
    return Math.max(1, toV - 1);
  });

  const diffLoadKey = computed(() =>
    mode() === "diff" && detail() !== undefined
      ? `${props.artifactId}:${effectiveDiffFrom()}:${activeVersion()}`
      : "",
  );

  let diffRequestSeq = 0;
  async function loadDiff(fromV: number, toV: number): Promise<void> {
    if (!host.can("artifacts.diff")) {
      return;
    }
    if (fromV === toV) {
      diffData.set(undefined);
      diffError.set("");
      return;
    }
    const req = ++diffRequestSeq;
    diffLoading.set(true);
    diffError.set("");
    try {
      const result = await host.call("artifacts", "diff", {
        artifactId: props.artifactId,
        fromVersion: fromV,
        toVersion: toV,
      });
      if (alive && req === diffRequestSeq) {
        diffData.set(result.diff);
      }
    } catch (error) {
      if (alive && req === diffRequestSeq) {
        diffError.set(problemText(error));
      }
    } finally {
      if (alive && req === diffRequestSeq) {
        diffLoading.set(false);
      }
    }
  }

  effect(() => {
    if (!diffLoadKey()) {
      return;
    }
    const fromV = untracked(() => effectiveDiffFrom());
    const toV = untracked(() => activeVersion());
    void loadDiff(fromV, toV);
  });

  const canDiff = computed(
    () => host.can("artifacts.diff") && versions().length > 1,
  );

  const modeOptions = computed(() => {
    const opts: { value: ViewMode; label: string }[] = [
      { value: "preview", label: uiText("artifactModePreview") },
      { value: "source", label: uiText("artifactModeSource") },
    ];
    if (canDiff()) {
      opts.push({ value: "diff", label: uiText("artifactModeDiff") });
    }
    return opts;
  });

  const annotationTaskId = (): string | null | undefined =>
    props.taskId ?? detail()?.taskId;
  const supportsAnchors = (): boolean =>
    kind() === "html" &&
    host.can("artifacts.comments") &&
    host.can("conversations.send");

  // Library viewers have no enclosing task chat to follow the Worker.
  // Keep its delivery status current while picking or editing a visual annotation.
  const taskTarget = computed(() => {
    const id = annotationTaskId();
    if (
      id === undefined ||
      id === null ||
      id === "" ||
      isDeleted() ||
      !supportsAnchors()
    ) {
      return undefined;
    }
    if (
      !annotation()?.anchor &&
      (mode() !== "preview" || props.active?.() === false)
    ) {
      return undefined;
    }
    return stateTargets.task(id);
  });
  follow(taskTarget);
  follow(() => {
    const target = taskTarget();
    const id = target && host.section(target, "task")?.executionConversationId;
    return id !== undefined && id !== ""
      ? stateTargets.conversation(id)
      : undefined;
  });

  const annotationAccess = computed(() =>
    resolveArtifactAnnotationAccess(host, {
      taskId: annotationTaskId(),
      conversationId: props.conversationId ?? detail()?.conversationId,
    }),
  );

  const canPickAnchor = (): boolean =>
    supportsAnchors() &&
    mode() === "preview" &&
    annotationAccess().writable &&
    !sending();

  effect(() => {
    if (!canPickAnchor() || textData()?.version !== activeVersion()) {
      annotating.set(false);
    }
  });

  function pickAnchor(anchor: ArtifactAnchor | null): void {
    const allowed =
      annotating() &&
      canPickAnchor() &&
      textData()?.version === activeVersion();
    annotating.set(false);
    if (!allowed || !anchor) {
      return;
    }
    const version = activeVersion();
    pinnedVersion.set(version);
    annotation.set({
      annotatedVersion: version,
      anchor,
      startLine: 0,
      endLine: 0,
      snippet: anchor.excerpt,
      feedback: annotation()?.feedback ?? "",
    });
    sendError.set("");
  }

  function openRangeAnnotation(
    startLine: number,
    endLine: number,
    snippet: string,
    diffSelection?: DiffSelection,
  ): void {
    const version = activeVersion();
    // Pin to the annotated version so incoming live updates do not jump underneath the draft,
    // while still allowing explicit version switching, View latest, and Compare.
    pinnedVersion.set(version);
    const existing = annotation();
    annotation.set({
      annotatedVersion: version,
      startLine,
      endLine,
      snippet,
      feedback: existing?.feedback ?? "",
      diffSelection,
    });
    sendError.set("");
  }

  function pickSourceLine(
    lineNumber: number,
    allLines: readonly string[],
  ): void {
    const current = annotation();
    if (
      current &&
      current.annotatedVersion === activeVersion() &&
      current.anchor === undefined &&
      current.diffSelection === undefined &&
      current.startLine === current.endLine &&
      current.startLine !== lineNumber
    ) {
      const lo = Math.min(current.startLine, lineNumber);
      const hi = Math.max(current.startLine, lineNumber);
      const snippet = allLines.slice(lo - 1, hi).join("\n");
      openRangeAnnotation(lo, hi, snippet);
      return;
    }
    const snippet = allLines[lineNumber - 1] ?? "";
    openRangeAnnotation(lineNumber, lineNumber, snippet);
  }

  function pickDiffLine(pointer: DiffLinePointer): void {
    const view = diffData();
    if (!view || view.binary) {
      return;
    }
    const anchor = diffAnchor();
    const start = anchor && anchor.hunk === pointer.hunk ? anchor : pointer;
    const selection = resolveDiffSelection(view, start, pointer, undefined);
    if (!selection) {
      return;
    }
    diffAnchor.set(start);
    const first = selection.selectedRows[0];
    const last = selection.selectedRows[selection.selectedRows.length - 1];
    const startLine = first?.new ?? first?.old ?? 1;
    const endLine = last?.new ?? last?.old ?? startLine;
    const snippet = selection.selectedRows.map((r) => r.text).join("\n");
    openRangeAnnotation(startLine, endLine, snippet, selection);
  }

  const diffState: DiffState = {
    place: (kindKey = "diff") => diffPlaces.get(kindKey),
    rememberPlace: (rowIndex, kindKey = "diff") => {
      diffPlaces.set(kindKey, rowIndex);
    },
    split: diffSplit,
    wrap: diffWrap,
    change: diffChange,
    canAnnotateDiff: () => annotationAccess().writable,
    annotateCurrent: (stopIndex, isSplit) => {
      const view = diffData();
      if (!view) {
        return;
      }
      const pointer = defaultAnchorInDiff(view, stopIndex, isSplit);
      if (pointer) {
        diffAnchor.set(undefined);
        pickDiffLine(pointer);
      }
    },
    pickDiffLine,
    annotation: () => {
      const draft = annotation();
      return draft?.diffSelection
        ? { selection: draft.diffSelection }
        : undefined;
    },
    edit: async (_path, _line) => {
      mode.set("source");
    },
  };

  async function sendAnnotation(): Promise<void> {
    const draft = annotation();
    const access = annotationAccess();
    if (!draft || !draft.feedback.trim() || !access.writable || sending()) {
      return;
    }
    if (draft.anchor && draft.feedback.trim().length > 4096) {
      sendError.set(uiText("artifactCommentLimit"));
      return;
    }
    sending.set(true);
    sendError.set("");
    try {
      const formatted = formatArtifactAnnotation({
        artifactId: props.artifactId,
        title: title(),
        version: draft.annotatedVersion,
        kind: kind(),
        startLine: draft.startLine,
        endLine: draft.endLine,
        anchor: draft.anchor,
        snippet: draft.snippet,
        feedback: draft.feedback,
      });
      await host.call("conversations", "send", {
        conversationId: access.conversationId,
        text: formatted,
        mode:
          access.kind === "task" && access.workerBusy ? delivery() : "steer",
      });
      annotation.set(undefined);
      diffAnchor.set(undefined);
      // Delivery is authoritative. A failed pin must never prompt a duplicate user turn.
      if (draft.anchor && host.can("artifacts.comments")) {
        try {
          await host.call("artifacts", "comments", {
            artifactId: props.artifactId,
            version: draft.annotatedVersion,
            add: { anchor: draft.anchor, body: draft.feedback.trim() },
          });
        } catch (error) {
          showToast({
            title: uiText("artifactCommentNotSaved"),
            body: problemText(error),
            tone: "red",
          });
          return;
        }
      }
      showToast({ title: uiText("artifactAnnotateSent") });
    } catch (error) {
      sendError.set(problemText(error));
    } finally {
      sending.set(false);
    }
  }

  function cancelAnnotation(): void {
    annotation.set(undefined);
    diffAnchor.set(undefined);
    sendError.set("");
  }

  async function togglePin(): Promise<void> {
    const d = detail();
    if (!d || !host.can("artifacts.updateMeta")) {
      return;
    }
    try {
      const res = await host.call("artifacts", "updateMeta", {
        artifactId: d.id,
        pinned: !d.pinned,
      });
      if (liveMeta() === undefined) {
        fetchedDetail.set(res.artifact);
      }
    } catch (error) {
      showToast({
        title: uiText("saveFailed"),
        body: problemText(error),
        tone: "red",
      });
    }
  }

  async function restoreCurrentVersion(): Promise<void> {
    const d = detail();
    if (!d || !host.can("artifacts.restoreVersion")) {
      return;
    }
    try {
      const res = await host.call("artifacts", "restoreVersion", {
        artifactId: d.id,
        version: activeVersion(),
      });
      if (liveMeta() === undefined) {
        fetchedDetail.set(res.artifact);
      }
      pinnedVersion.set(undefined);
      showToast({
        title: uiText("artifactRestoredVersion", {
          version: res.version.version,
        }),
      });
    } catch (error) {
      showToast({
        title: uiText("saveFailed"),
        body: problemText(error),
        tone: "red",
      });
    }
  }

  const canResetKv = (): boolean =>
    kind() === "html" && canClearArtifactKv(host);

  async function resetKvState(): Promise<void> {
    if (!canClearArtifactKv(host)) {
      return;
    }
    try {
      await clearArtifactKv(host, props.artifactId);
      webReload.update((n) => n + 1);
      showToast({ title: uiText("artifactResetKvDone") });
    } catch (error) {
      showToast({
        title: uiText("saveFailed"),
        body: problemText(error),
        tone: "red",
      });
    }
  }

  async function deleteArtifact(): Promise<void> {
    const d = detail();
    if (!d || !host.can("artifacts.delete")) {
      return;
    }
    const savedTitle = d.title;
    try {
      await host.call("artifacts", "delete", { artifactId: d.id });
      showToast({
        title: uiText("artifactDeletedToast", { title: savedTitle }),
        duration: undoMs,
        action: host.can("artifacts.restore")
          ? {
              label: uiText("undo"),
              onPress: () => {
                void host
                  .call("artifacts", "restore", { artifactId: d.id })
                  .catch(() => {});
              },
            }
          : undefined,
      });
      props.onDeleted?.();
    } catch (error) {
      showToast({
        title: uiText("saveFailed"),
        body: problemText(error),
        tone: "red",
      });
    }
  }

  async function submitExportToWorkspace(overwrite = false): Promise<void> {
    const targetPath = (
      overwrite ? (exportOverwritePath() ?? exportPath()) : exportPath()
    ).trim();
    if (!props.workspaceTarget || !targetPath || exporting()) {
      return;
    }
    exporting.set(true);
    exportError.set("");
    try {
      const res = await host.call("artifacts", "exportToWorkspace", {
        artifactId: props.artifactId,
        version: activeVersion(),
        target: props.workspaceTarget,
        path: targetPath,
        overwrite,
      });
      exportOpen.set(false);
      exportOverwritePath.set(undefined);
      showToast({
        title: uiText("artifactExported", { path: res.path }),
      });
    } catch (error) {
      if (
        !overwrite &&
        error instanceof WireError &&
        error.problem?.code === "file_exists"
      ) {
        exportOverwritePath.set(targetPath);
        return;
      }
      exportError.set(problemText(error));
    } finally {
      exporting.set(false);
    }
  }

  const versionItems = computed(() =>
    versions().map((ver) => ({
      value: String(ver.version),
      title:
        ver.version === latestVersion()
          ? uiText("artifactVersionLatest", { version: ver.version })
          : uiText("artifactVersionOption", { version: ver.version }),
    })),
  );

  const sourceLines = computed(() => {
    const text = textData()?.text ?? "";
    return text.replaceAll("\r\n", "\n").split("\n");
  });

  const markdownBlocks = computed(() =>
    splitMarkdownBlocks(textData()?.text ?? ""),
  );

  const staleAnnotation = computed(() => {
    const draft = annotation();
    return draft !== undefined && draft.annotatedVersion !== latestVersion();
  });

  return {
    host,
    detail,
    isDeleted,
    versions,
    loadingDetail,
    loadError,
    fetchDetail,
    pinnedVersion,
    mode,
    diffFrom,
    svgBg,
    imageActual,
    lightboxIndex,
    webReload,
    textData,
    textLoading,
    textError,
    loadText,
    picture,
    diffData,
    diffLoading,
    diffError,
    diffState,
    effectiveDiffFrom,
    loadDiff,
    canDiff,
    modeOptions,
    activeVersion,
    activeVersionEntry,
    latestVersion,
    hasNewerVersion,
    title,
    kind,
    filename,
    versionItems,
    sourceLines,
    markdownBlocks,
    annotation,
    annotating,
    canPickAnchor,
    pickAnchor,
    annotationAccess,
    staleAnnotation,
    delivery,
    sending,
    sendError,
    openRangeAnnotation,
    pickSourceLine,
    sendAnnotation,
    cancelAnnotation,
    togglePin,
    restoreCurrentVersion,
    canResetKv,
    resetKvState,
    deleteArtifact,
    exportOpen,
    exportPath,
    exporting,
    exportError,
    exportOverwritePath,
    submitExportToWorkspace,
  };
}

export type ArtifactViewerState = ReturnType<typeof createArtifactViewerState>;
