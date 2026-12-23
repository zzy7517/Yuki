/**
 * Central Artifact viewer (`ArtifactViewer` + `CenterArtifactTabView`):
 * - Version selector (`v1..vN`), mode switch (`Preview` / `Source` / `Diff`), action menu
 *   (Copy, Download, Export to workspace, Pin, Restore version, Reset KV, Delete + undo toast).
 * - Native renderers for `markdown` (top-level block splitter with V2 reading-mode annotations),
 *   `html` (`ArtifactWebViewFrame` with LRU unmount & V2 KV), `mermaid` (`MermaidBlock`),
 *   `svg` (strict read-only sandbox WebView + background switch), `image` (`PictureStage` +
 *   `Lightbox`), `file` (numbered source or binary metadata card).
 * - V2 version Diff reusing `WorkspaceDiff` via a lightweight local `DiffState` adapter.
 * - V2 Markdown/Source/Diff line annotation draft box with stale version detection and
 *   auto-upgrade draft protection via `registerArtifactDraft`.
 */
import type {
  ArtifactDetail,
  ArtifactReadTextResult,
  ArtifactVersionView,
  WorkspaceDiffView,
  WorkspaceTarget,
} from "@yuki/client-contracts";
import { stateTargets } from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import {
  cleanup,
  Clipboard,
  computed,
  effect,
  Scroll,
  signal,
  untracked,
  View,
} from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  Markdown,
  row,
  Screen as useScreen,
  Selectable,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { MermaidBlock } from "../../components/mermaid";
import { Lightbox, PictureStage } from "../../components/picture-viewer";
import { showToast, undoMs } from "../../components/toast";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import {
  artifactKindLabel,
  artifactPictureOf,
  downloadArtifactFile,
  registerArtifactDraft,
  touchArtifactDrafts,
} from "../../services/artifacts";
import { canSaveFiles, createFileSaver } from "../../services/file-saver";
import { follow, relativeTime, useHost } from "../../services/host";
import { fileSize } from "../../services/pictures";
import { problemText } from "../../services/problem-text";
import {
  Badge,
  Card,
  ConfirmDialog,
  Field,
  FieldDialog,
  LayoutSelect,
  Segmented,
  WarningLine,
} from "../../ui";
import {
  artifactAnnotationBlockedText,
  formatArtifactAnnotation,
  resolveArtifactAnnotationAccess,
  splitMarkdownBlocks,
} from "./artifact-annotation";
import type {
  CenterArtifactTab,
  CenterTabsController,
} from "./center-tabs-state";
import { ArtifactWebViewFrame } from "./widgets/artifact-webview-frame";
import type { SvgBackgroundMode } from "./widgets/artifact-webview";
import {
  defaultAnchorInDiff,
  resolveDiffSelection,
  type DiffLinePointer,
  type DiffSelection,
} from "./workspace-annotation";
import { WorkspaceDiff, type DiffState } from "./workspace-diff";
import type { WorkspacePlaceKind } from "./workspace-state";

type ViewMode = "preview" | "source" | "diff";

interface ArtifactAnnotationDraft {
  annotatedVersion: number;
  startLine: number;
  endLine: number;
  snippet: string;
  feedback: string;
  diffSelection?: DiffSelection | undefined;
}

const lineNumberWidth = space[32];
const metaLabelWidth = 96;

export function ArtifactViewer(props: {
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
  onDraftChange?: (dirty: boolean) => void;
  onDiscardRegister?: (discard: () => void) => void;
  onDeleted?: () => void;
  onDraftPrompt?: (text: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const layout = useScreen();
  const phone = () => layout() === "phone";
  const saver = createFileSaver();

  follow(() => stateTargets.artifact(props.artifactId));

  const targetName = () => stateTargets.artifact(props.artifactId);
  const liveMeta = () =>
    host.section<ArtifactDetail | null>(targetName(), "meta");
  const liveVersions = () =>
    host.section<ArtifactVersionView[]>(targetName(), "versions") ?? [];

  const fetchedDetail = signal<ArtifactDetail | undefined>(undefined);
  const loadError = signal<string>("");
  const loadingDetail = signal(false);

  const detail = computed((): ArtifactDetail | undefined => {
    const meta = liveMeta();
    const fallback = fetchedDetail();
    if (meta) {
      const versions = liveVersions();
      return {
        ...meta,
        versions: versions.length > 0 ? versions : meta.versions,
      };
    }
    return fallback;
  });

  const versions = computed((): ArtifactVersionView[] => {
    const d = detail();
    if (!d) return [];
    return [...d.versions].sort((a, b) => b.version - a.version);
  });

  const pinnedVersion = signal<number | undefined>(props.initialVersion);
  const mode = signal<ViewMode>(props.initialMode ?? "preview");
  const diffFrom = signal<number | undefined>(props.initialDiffFrom);
  const svgBg = signal<SvgBackgroundMode>("light");
  const imageActual = signal(false);
  const lightboxIndex = signal<number | undefined>(undefined);
  const webReload = signal(0);

  // Content state for text artifacts
  const textData = signal<ArtifactReadTextResult | undefined>(undefined);
  const textLoading = signal(false);
  const textError = signal("");

  // Diff state (V2)
  const diffData = signal<WorkspaceDiffView | undefined>(undefined);
  const diffLoading = signal(false);
  const diffError = signal("");
  const diffSplit = signal(true);
  const diffWrap = signal(false);
  const diffChange = signal(0);
  const diffPlaces = new Map<WorkspacePlaceKind, number>();
  const diffAnchor = signal<DiffLinePointer | undefined>(undefined);

  // Annotation state (V2)
  const annotation = signal<ArtifactAnnotationDraft | undefined>(undefined);
  const delivery = signal<"steer" | "queue">("steer");
  const sending = signal(false);
  const sendError = signal("");

  // Export to workspace dialog state
  const exportOpen = signal(false);
  const exportPath = signal("");
  const exporting = signal(false);
  const exportError = signal("");
  const exportOverwritePath = signal<string | undefined>(undefined);

  const activeVersion = computed((): number => {
    const draft = annotation();
    if (draft !== undefined) return draft.annotatedVersion;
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

  const title = () => detail()?.title ?? props.initialTitle ?? props.artifactId;
  const kind = () => detail()?.kind ?? "file";
  const filename = () =>
    activeVersionEntry()?.filename ??
    detail()?.filename ??
    `${props.artifactId}.txt`;

  // Sync external tab jumps (re-clicking card with a different version/mode).
  let lastJump = untracked(() => props.jumpSeq?.() ?? 0);
  effect(() => {
    const seq = props.jumpSeq?.() ?? 0;
    if (seq === lastJump) return;
    lastJump = seq;
    if (props.initialVersion !== undefined)
      pinnedVersion.set(props.initialVersion);
    if (props.initialMode !== undefined) mode.set(props.initialMode);
    if (props.initialDiffFrom !== undefined)
      diffFrom.set(props.initialDiffFrom);
  });

  // Register unsent annotation draft with auto-upgrade protection & parent tab hooks.
  const hasUnsentDraft = () => (annotation()?.feedback.trim() ?? "") !== "";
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

  async function fetchDetail() {
    if (!host.can("artifacts.get")) return;
    loadingDetail.set(true);
    loadError.set("");
    try {
      const result = await host.call("artifacts", "get", {
        artifactId: props.artifactId,
      });
      if (alive) fetchedDetail.set(result.artifact);
    } catch (error) {
      if (alive) loadError.set(problemText(error));
    } finally {
      if (alive) loadingDetail.set(false);
    }
  }

  effect(() => {
    props.artifactId;
    void fetchDetail();
  });

  // Load UTF-8 text whenever artifactId or activeVersion changes (except pure image).
  let textRequestSeq = 0;
  async function loadText(version: number) {
    if (!host.can("artifacts.readText")) return;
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
    const d = detail();
    const v = activeVersion();
    if (!d) return;
    if (d.kind === "image") return;
    void loadText(v);
  });

  // Image picture handle
  const picture = computed(() => {
    const d = detail();
    const ver = activeVersionEntry();
    const handle = artifactPictureOf(host, {
      artifactId: props.artifactId,
      version: activeVersion(),
      filename: ver?.filename ?? d?.filename ?? "image.png",
      size: ver?.size ?? d?.size ?? 0,
      contentType: ver?.contentType ?? d?.contentType,
    });
    if (d?.kind === "image") handle.load();
    return handle;
  });

  // Diff version resolution and fetch
  const effectiveDiffFrom = computed(() => {
    const toV = activeVersion();
    const chosen = diffFrom();
    if (chosen !== undefined && chosen !== toV) return chosen;
    return Math.max(1, toV - 1);
  });

  let diffRequestSeq = 0;
  async function loadDiff(fromV: number, toV: number) {
    if (!host.can("artifacts.diff")) return;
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
    if (mode() !== "diff") return;
    const fromV = effectiveDiffFrom();
    const toV = activeVersion();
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

  // Annotation target access (task worker or conversation)
  const annotationAccess = computed(() =>
    resolveArtifactAnnotationAccess(host, {
      taskId: props.taskId ?? detail()?.taskId,
      conversationId: props.conversationId ?? detail()?.conversationId,
    }),
  );

  function openRangeAnnotation(
    startLine: number,
    endLine: number,
    snippet: string,
    diffSelection?: DiffSelection,
  ) {
    const existing = annotation();
    annotation.set({
      annotatedVersion: activeVersion(),
      startLine,
      endLine,
      snippet,
      feedback: existing?.feedback ?? "",
      diffSelection,
    });
    sendError.set("");
  }

  function pickSourceLine(lineNumber: number, allLines: readonly string[]) {
    const current = annotation();
    if (
      current &&
      current.annotatedVersion === activeVersion() &&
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

  function pickDiffLine(pointer: DiffLinePointer) {
    const view = diffData();
    if (!view || view.binary) return;
    const anchor = diffAnchor();
    const start = anchor && anchor.hunk === pointer.hunk ? anchor : pointer;
    const selection = resolveDiffSelection(view, start, pointer, undefined);
    if (!selection) return;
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
      if (!view) return;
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

  async function sendAnnotation() {
    const draft = annotation();
    const access = annotationAccess();
    if (!draft || !draft.feedback.trim() || !access.writable || sending()) {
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
        snippet: draft.snippet,
        feedback: draft.feedback,
      });
      await host.call("conversations", "send", {
        conversationId: access.conversationId,
        text: formatted,
        mode: access.workerBusy ? delivery() : "steer",
      });
      annotation.set(undefined);
      diffAnchor.set(undefined);
      showToast({ title: uiText("artifactAnnotateSent") });
    } catch (error) {
      sendError.set(problemText(error));
    } finally {
      sending.set(false);
    }
  }

  async function togglePin() {
    const d = detail();
    if (!d || !host.can("artifacts.updateMeta")) return;
    try {
      const res = await host.call("artifacts", "updateMeta", {
        artifactId: d.id,
        pinned: !d.pinned,
      });
      fetchedDetail.set(res.artifact);
    } catch (error) {
      showToast({
        title: uiText("saveFailed"),
        body: problemText(error),
        tone: "red",
      });
    }
  }

  async function restoreCurrentVersion() {
    const d = detail();
    if (!d || !host.can("artifacts.restoreVersion")) return;
    try {
      const res = await host.call("artifacts", "restoreVersion", {
        artifactId: d.id,
        version: activeVersion(),
      });
      fetchedDetail.set(res.artifact);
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

  async function resetKvState() {
    if (!host.can("artifacts.kvList") || !host.can("artifacts.kvDelete"))
      return;
    try {
      const listed = await host.call("artifacts", "kvList", {
        artifactId: props.artifactId,
      });
      for (const key of Object.keys(listed.entries)) {
        await host.call("artifacts", "kvDelete", {
          artifactId: props.artifactId,
          key,
        });
      }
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

  async function deleteArtifact() {
    const d = detail();
    if (!d || !host.can("artifacts.delete")) return;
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

  async function submitExportToWorkspace(overwrite = false) {
    const targetPath = (
      overwrite ? (exportOverwritePath() ?? exportPath()) : exportPath()
    ).trim();
    if (!props.workspaceTarget || !targetPath || exporting()) return;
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
    return text.replace(/\r\n/g, "\n").split("\n");
  });

  const markdownBlocks = computed(() =>
    splitMarkdownBlocks(textData()?.text ?? ""),
  );

  const staleAnnotation = computed(() => {
    const draft = annotation();
    return draft !== undefined && draft.annotatedVersion !== latestVersion();
  });

  const actionButtonSize = () => (phone() ? control.touch : control.sm);

  return (
    <View
      testID={`center-artifact-view-${props.artifactId}`}
      style={{ ...grow, minHeight: 0, backgroundColor: c().canvas }}
    >
      {/* Header bar */}
      <View
        testID="artifact-viewer-header"
        style={{
          ...row,
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[8],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().canvas,
          flexShrink: 0,
        }}
      >
        <View
          style={{
            ...row,
            alignItems: "center",
            gap: space[8],
            flex: 1,
            minWidth: 0,
          }}
        >
          <Icon name="artifact" size={icon.md} tone="ink" />
          <Label
            variant="small"
            weight={weight.strong}
            lines={1}
            style={{ flexShrink: 1, minWidth: 0 }}
          >
            {title()}
          </Label>
          <If when={versions().length > 1}>
            <LayoutSelect
              accessibilityLabel={uiText("artifactVersionPicker")}
              items={versionItems()}
              value={String(activeVersion())}
              onChange={({ value }) => {
                const parsed = Number(value);
                if (!Number.isFinite(parsed)) return;
                pinnedVersion.set(
                  parsed === latestVersion() ? undefined : parsed,
                );
              }}
            />
          </If>
          <If when={versions().length <= 1}>
            <Badge
              size="caption"
              tone="neutral"
              label={uiText("artifactVersionTag", {
                version: activeVersion(),
              })}
            />
          </If>
          <If when={detail()?.pinned}>
            <Badge
              size="caption"
              tone="neutral"
              label={uiText("artifactPinned")}
            />
          </If>
        </View>

        <View
          style={{
            ...row,
            alignItems: "center",
            gap: space[8],
            flexShrink: 0,
          }}
        >
          <If when={kind() !== "image"}>
            <Segmented<ViewMode>
              value={mode()}
              options={modeOptions()}
              height={actionButtonSize()}
              labelVariant="caption"
              onChange={(next) => {
                mode.set(next);
                if (next === "diff" && diffFrom() === undefined) {
                  diffFrom.set(Math.max(1, activeVersion() - 1));
                }
              }}
            />
          </If>

          <If when={kind() === "html" && mode() === "preview"}>
            <Button
              label={uiText("artifactRefresh")}
              tooltip={uiText("artifactRefresh")}
              icon="refresh"
              iconOnly
              tone="ghost"
              size={actionButtonSize()}
              iconSize={icon.sm}
              onPress={() => webReload.update((n) => n + 1)}
            />
          </If>

          <ActionMenu label={uiText("artifactMoreActions")}>
            <If when={textData()?.text !== undefined && !textData()?.binary}>
              <ActionItem
                label={uiText("artifactCopy")}
                onSelect={() => {
                  void Clipboard.writeText(textData()?.text ?? "")
                    .then(() => showToast({ title: uiText("copied") }))
                    .catch(() => {});
                }}
              />
            </If>
            <If when={canSaveFiles()}>
              <ActionItem
                label={uiText("artifactDownload")}
                onSelect={() => {
                  void downloadArtifactFile(host, saver, {
                    artifactId: props.artifactId,
                    version: activeVersion(),
                    filename: filename(),
                    contentType: activeVersionEntry()?.contentType,
                  });
                }}
              />
            </If>
            <If
              when={
                props.workspaceTarget !== undefined &&
                host.can("artifacts.exportToWorkspace")
              }
            >
              <ActionItem
                label={uiText("artifactExportToWorkspace")}
                onSelect={() => {
                  exportPath.set(filename());
                  exportError.set("");
                  exportOpen.set(true);
                }}
              />
            </If>
            <If when={host.can("artifacts.updateMeta")}>
              <ActionItem
                label={uiText(
                  detail()?.pinned ? "artifactUnpin" : "artifactPin",
                )}
                onSelect={() => void togglePin()}
              />
            </If>
            <If
              when={hasNewerVersion() && host.can("artifacts.restoreVersion")}
            >
              <ActionItem
                label={uiText("artifactRestoreVersion")}
                onSelect={() => void restoreCurrentVersion()}
              />
            </If>
            <If
              when={
                kind() === "html" &&
                host.can("artifacts.kvList") &&
                host.can("artifacts.kvDelete")
              }
            >
              <ActionItem
                label={uiText("artifactResetKv")}
                onSelect={() => void resetKvState()}
              />
            </If>
            <If when={host.can("artifacts.delete")}>
              <ActionItem
                label={uiText("artifactDelete")}
                onSelect={() => void deleteArtifact()}
              />
            </If>
          </ActionMenu>
        </View>
      </View>

      {/* Newer version available bar */}
      <If when={hasNewerVersion()}>
        <View
          testID="artifact-newer-banner"
          style={{
            ...row,
            alignItems: "center",
            justifyContent: "space-between",
            gap: space[8],
            paddingHorizontal: space[12],
            paddingVertical: space[4],
            borderBottomWidth: border.hair,
            borderColor: c().border,
            backgroundColor: c().surface,
            flexShrink: 0,
          }}
        >
          <Label variant="caption" tone="muted" style={{ flex: 1 }}>
            {uiText("artifactUpdatedBanner", { version: latestVersion() })}
          </Label>
          <View style={{ ...row, gap: space[4] }}>
            <If when={canDiff()}>
              <Button
                label={uiText("artifactCompare")}
                tone="ghost"
                size={control.sm}
                labelVariant="caption"
                onPress={() => {
                  diffFrom.set(activeVersion());
                  pinnedVersion.set(undefined);
                  mode.set("diff");
                }}
              />
            </If>
            <Button
              label={uiText("artifactViewLatest")}
              tone="ghost"
              size={control.sm}
              labelVariant="caption"
              onPress={() => pinnedVersion.set(undefined)}
            />
          </View>
        </View>
      </If>

      {/* Main body */}
      <View style={{ ...grow, minHeight: 0 }}>
        <If when={!detail() && (loadingDetail() || loadError() !== "")}>
          <EmptyState
            size="page"
            status={loadError() !== "" ? "error" : "loading"}
            loading={uiText("artifactLoading")}
            error={{
              title: uiText("artifactLoadFailed"),
              description: loadError(),
              retry: () => void fetchDetail(),
              retrying: loadingDetail(),
            }}
            empty={{ title: uiText("artifactEmptyTitle") }}
          />
        </If>

        <If when={detail() !== undefined}>
          {/* DIFF MODE */}
          <If when={mode() === "diff"}>
            <View style={{ ...grow, minHeight: 0 }}>
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  gap: space[8],
                  paddingHorizontal: space[12],
                  paddingVertical: space[4],
                  borderBottomWidth: border.hair,
                  borderColor: c().border,
                  backgroundColor: c().surface,
                  flexShrink: 0,
                }}
              >
                <Label variant="caption" tone="muted">
                  {uiText("artifactDiffFrom")}
                </Label>
                <LayoutSelect
                  accessibilityLabel={uiText("artifactDiffFrom")}
                  items={versionItems()}
                  value={String(effectiveDiffFrom())}
                  onChange={({ value }) => {
                    const parsed = Number(value);
                    if (Number.isFinite(parsed)) diffFrom.set(parsed);
                  }}
                />
                <Label variant="caption" tone="muted">
                  {uiText("artifactDiffTo")}
                </Label>
                <LayoutSelect
                  accessibilityLabel={uiText("artifactDiffTo")}
                  items={versionItems()}
                  value={String(activeVersion())}
                  onChange={({ value }) => {
                    const parsed = Number(value);
                    if (Number.isFinite(parsed)) {
                      pinnedVersion.set(
                        parsed === latestVersion() ? undefined : parsed,
                      );
                    }
                  }}
                />
              </View>
              <If when={effectiveDiffFrom() === activeVersion()}>
                <View style={{ padding: space[16] }}>
                  <Label variant="small" tone="muted">
                    {uiText("artifactDiffSameVersion")}
                  </Label>
                </View>
              </If>
              <If
                when={
                  effectiveDiffFrom() !== activeVersion() &&
                  (diffLoading() || diffError() !== "")
                }
              >
                <EmptyState
                  size="page"
                  status={diffError() !== "" ? "error" : "loading"}
                  loading={uiText("artifactLoading")}
                  error={{
                    title: uiText("artifactDiffFailed"),
                    description: diffError(),
                    retry: () =>
                      void loadDiff(effectiveDiffFrom(), activeVersion()),
                    retrying: diffLoading(),
                  }}
                  empty={{ title: uiText("artifactDiffEmpty") }}
                />
              </If>
              <If
                when={
                  effectiveDiffFrom() !== activeVersion() &&
                  !diffLoading() &&
                  diffError() === "" &&
                  diffData() !== undefined
                }
              >
                <WorkspaceDiff
                  view={diffData()!}
                  state={diffState}
                  active={props.active}
                />
              </If>
            </View>
          </If>

          {/* SOURCE MODE */}
          <If when={mode() === "source"}>
            <If
              when={
                !textLoading() && textError() === "" && textData() !== undefined
              }
              else={
                <EmptyState
                  size="page"
                  status={textError() !== "" ? "error" : "loading"}
                  loading={uiText("artifactLoading")}
                  error={{
                    title: uiText("artifactLoadFailed"),
                    description: textError(),
                    retry: () => void loadText(activeVersion()),
                    retrying: textLoading(),
                  }}
                  empty={{ title: uiText("artifactEmptyTitle") }}
                />
              }
            >
              <If
                when={!textData()?.binary}
                else={
                  <View style={{ padding: space[16] }}>
                    <Label variant="small" tone="muted">
                      {uiText("artifactBinaryNotice")}
                    </Label>
                  </View>
                }
              >
                <SmoothScroll style={grow}>
                  <View style={{ paddingVertical: space[8] }}>
                    <Each of={sourceLines()} key={(_line, idx) => String(idx)}>
                      {(line, index) => {
                        const lineNo = () => index() + 1;
                        const selected = () => {
                          const draft = annotation();
                          return (
                            draft !== undefined &&
                            draft.annotatedVersion === activeVersion() &&
                            lineNo() >= draft.startLine &&
                            lineNo() <= draft.endLine
                          );
                        };
                        return (
                          <View
                            testID={`artifact-source-line-${lineNo()}`}
                            style={{
                              ...row,
                              alignItems: "baseline",
                              gap: space[8],
                              paddingHorizontal: space[12],
                              minHeight: space[20],
                              backgroundColor: selected()
                                ? c().selected
                                : undefined,
                            }}
                          >
                            <View
                              role="button"
                              testID={`artifact-source-annotate-${lineNo()}`}
                              accessibilityLabel={uiText(
                                "artifactAnnotateLine",
                                {
                                  line: lineNo(),
                                },
                              )}
                              accessibilityState={{ selected: selected() }}
                              onPress={() =>
                                pickSourceLine(lineNo(), sourceLines())
                              }
                              hoverStyle={{ backgroundColor: c().selectedSoft }}
                              focusVisibleStyle={focusRing(c(), "inset")}
                              style={{
                                width: lineNumberWidth,
                                alignItems: "flex-end",
                                flexShrink: 0,
                                cursor: "pointer",
                              }}
                            >
                              <Label
                                variant="caption"
                                mono
                                tone={selected() ? "ink" : "faint"}
                              >
                                {String(lineNo())}
                              </Label>
                            </View>
                            <Selectable style={{ flex: 1, minWidth: 0 }}>
                              <Label variant="small" mono>
                                {line() || " "}
                              </Label>
                            </Selectable>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </SmoothScroll>
              </If>
            </If>
          </If>

          {/* PREVIEW MODE */}
          <If when={mode() === "preview"}>
            {/* IMAGE */}
            <If when={kind() === "image"}>
              <View style={{ ...grow, minHeight: 0 }}>
                <View
                  style={{
                    ...row,
                    alignItems: "center",
                    justifyContent: "flex-end",
                    gap: space[4],
                    paddingHorizontal: space[12],
                    paddingVertical: space[4],
                    borderBottomWidth: border.hair,
                    borderColor: c().border,
                    backgroundColor: c().surface,
                    flexShrink: 0,
                  }}
                >
                  <Button
                    label={uiText(
                      imageActual()
                        ? "artifactImageFit"
                        : "artifactImageActual",
                    )}
                    tone="ghost"
                    size={control.sm}
                    labelVariant="caption"
                    onPress={() => imageActual.update((was) => !was)}
                  />
                  <Button
                    label={uiText("artifactImageFullscreen")}
                    icon="external"
                    tone="ghost"
                    size={control.sm}
                    iconSize={icon.sm}
                    labelVariant="caption"
                    onPress={() => lightboxIndex.set(0)}
                  />
                </View>
                <View
                  style={{
                    ...grow,
                    minHeight: 0,
                    backgroundColor: c().surface,
                  }}
                >
                  <PictureStage
                    picture={picture}
                    actual={imageActual}
                    onToggleActual={() => imageActual.update((was) => !was)}
                    testID="artifact-image-stage"
                  />
                </View>
                <Lightbox
                  pictures={() => [picture()]}
                  index={lightboxIndex}
                  onIndex={lightboxIndex.set}
                />
              </View>
            </If>

            {/* TEXT-BASED KINDS */}
            <If when={kind() !== "image"}>
              <If
                when={
                  !textLoading() &&
                  textError() === "" &&
                  textData() !== undefined
                }
                else={
                  <EmptyState
                    size="page"
                    status={textError() !== "" ? "error" : "loading"}
                    loading={uiText("artifactLoading")}
                    error={{
                      title: uiText("artifactLoadFailed"),
                      description: textError(),
                      retry: () => void loadText(activeVersion()),
                      retrying: textLoading(),
                    }}
                    empty={{ title: uiText("artifactEmptyTitle") }}
                  />
                }
              >
                {/* MARKDOWN */}
                <If when={kind() === "markdown"}>
                  <SmoothScroll style={grow}>
                    <View
                      testID="artifact-markdown-preview"
                      style={{
                        padding: space[16],
                        gap: space[12],
                      }}
                    >
                      <Each
                        of={markdownBlocks()}
                        key={(block) => `${block.index}:${block.startLine}`}
                      >
                        {(block) => {
                          const selected = () => {
                            const draft = annotation();
                            return (
                              draft !== undefined &&
                              draft.annotatedVersion === activeVersion() &&
                              draft.startLine <= block().endLine &&
                              draft.endLine >= block().startLine
                            );
                          };
                          return (
                            <View
                              testID={`artifact-md-block-${block().index}`}
                              style={{
                                ...row,
                                alignItems: "flex-start",
                                gap: space[8],
                                padding: space[8],
                                borderRadius: radius.md,
                                borderLeftWidth: selected() ? border.thick : 0,
                                borderColor: c().ink,
                                backgroundColor: selected()
                                  ? c().selectedSoft
                                  : undefined,
                              }}
                            >
                              <View style={{ flex: 1, minWidth: 0 }}>
                                <Markdown value={block().text} />
                              </View>
                              <Button
                                label={uiText("artifactAnnotateBlock", {
                                  start: block().startLine,
                                  end: block().endLine,
                                })}
                                tooltip={uiText("artifactAnnotate")}
                                icon="chat"
                                iconOnly
                                tone="ghost"
                                size={control.sm}
                                iconSize={icon.sm}
                                iconTestID={`artifact-md-annotate-${block().index}`}
                                onPress={() =>
                                  openRangeAnnotation(
                                    block().startLine,
                                    block().endLine,
                                    block().text,
                                  )
                                }
                              />
                            </View>
                          );
                        }}
                      </Each>
                    </View>
                  </SmoothScroll>
                </If>

                {/* HTML */}
                <If when={kind() === "html"}>
                  <ArtifactWebViewFrame
                    artifactId={props.artifactId}
                    title={title()}
                    mode="html"
                    code={() => textData()?.text ?? ""}
                    active={props.active}
                    reloadKey={webReload}
                    onDraft={props.onDraftPrompt}
                  />
                </If>

                {/* MERMAID */}
                <If when={kind() === "mermaid"}>
                  <SmoothScroll style={grow}>
                    <View style={{ padding: space[16] }}>
                      <MermaidBlock code={textData()?.text ?? ""} />
                    </View>
                  </SmoothScroll>
                </If>

                {/* SVG */}
                <If when={kind() === "svg"}>
                  <View style={{ ...grow, minHeight: 0 }}>
                    <View
                      style={{
                        ...row,
                        alignItems: "center",
                        justifyContent: "flex-end",
                        gap: space[8],
                        paddingHorizontal: space[12],
                        paddingVertical: space[4],
                        borderBottomWidth: border.hair,
                        borderColor: c().border,
                        backgroundColor: c().surface,
                        flexShrink: 0,
                      }}
                    >
                      <Segmented<SvgBackgroundMode>
                        value={svgBg()}
                        height={control.sm}
                        labelVariant="caption"
                        options={[
                          {
                            value: "light",
                            label: uiText("artifactSvgBgLight"),
                          },
                          { value: "dark", label: uiText("artifactSvgBgDark") },
                          {
                            value: "checker",
                            label: uiText("artifactSvgBgChecker"),
                          },
                        ]}
                        onChange={svgBg.set}
                      />
                    </View>
                    <ArtifactWebViewFrame
                      artifactId={props.artifactId}
                      title={title()}
                      mode="svg"
                      code={() => textData()?.text ?? ""}
                      svgBackground={svgBg}
                      active={props.active}
                      reloadKey={webReload}
                    />
                  </View>
                </If>

                {/* FILE */}
                <If when={kind() === "file"}>
                  <If
                    when={textData()?.binary}
                    else={
                      <SmoothScroll style={grow}>
                        <Scroll
                          horizontal
                          contentStyle={{ padding: space[12] }}
                        >
                          <Selectable>
                            <Label variant="small" mono>
                              {textData()?.text ?? ""}
                            </Label>
                          </Selectable>
                        </Scroll>
                      </SmoothScroll>
                    }
                  >
                    <SmoothScroll style={grow}>
                      <View style={{ padding: space[16], gap: space[12] }}>
                        <Card
                          style={{
                            padding: space[16],
                            gap: space[12],
                            backgroundColor: c().surface,
                            borderWidth: border.hair,
                            borderColor: c().border,
                            borderRadius: radius.lg,
                          }}
                        >
                          <Label variant="small" tone="muted">
                            {uiText("artifactBinaryNotice")}
                          </Label>
                          <MetaRow
                            label={uiText("artifactMetaFilename")}
                            value={filename()}
                            mono
                          />
                          <MetaRow
                            label={uiText("artifactMetaType")}
                            value={
                              activeVersionEntry()?.contentType ??
                              detail()?.contentType ??
                              ""
                            }
                            mono
                          />
                          <MetaRow
                            label={uiText("artifactMetaSize")}
                            value={fileSize(
                              activeVersionEntry()?.size ?? detail()?.size ?? 0,
                            )}
                            mono
                          />
                          <MetaRow
                            label={uiText("artifactMetaHash")}
                            value={(
                              activeVersionEntry()?.sha256 ??
                              detail()?.sha256 ??
                              ""
                            ).slice(0, 16)}
                            mono
                          />
                          <MetaRow
                            label={uiText("artifactMetaUpdated")}
                            value={relativeTime(
                              activeVersionEntry()?.createdAt ??
                                detail()?.updatedAt ??
                                0,
                            )}
                          />
                          <If when={Boolean(activeVersionEntry()?.sourcePath)}>
                            <MetaRow
                              label={uiText("artifactMetaSource")}
                              value={activeVersionEntry()?.sourcePath ?? ""}
                              mono
                            />
                          </If>
                          <View style={{ ...row, gap: space[8] }}>
                            <If when={canSaveFiles()}>
                              <Button
                                label={uiText("artifactDownload")}
                                icon="download"
                                tone="plain"
                                size={control.md}
                                onPress={() =>
                                  void downloadArtifactFile(host, saver, {
                                    artifactId: props.artifactId,
                                    version: activeVersion(),
                                    filename: filename(),
                                    contentType:
                                      activeVersionEntry()?.contentType,
                                  })
                                }
                              />
                            </If>
                          </View>
                        </Card>
                      </View>
                    </SmoothScroll>
                  </If>
                </If>
              </If>
            </If>
          </If>
        </If>
      </View>

      {/* V2 Inline Annotation Draft Box */}
      <If when={annotation()}>
        {(draft) => {
          const access = () => annotationAccess();
          const rangeLabel = () =>
            draft().startLine === draft().endLine
              ? uiText("artifactAnnotateSingleLine", {
                  line: draft().startLine,
                })
              : uiText("artifactAnnotateRange", {
                  start: draft().startLine,
                  end: draft().endLine,
                });
          const annotationHeader = () =>
            `${title()} · ${uiText("artifactVersionTag", { version: draft().annotatedVersion })} · ${rangeLabel()}`;
          return (
            <View
              testID="artifact-annotation-box"
              style={{
                borderTopWidth: border.hair,
                borderColor: c().border,
                backgroundColor: c().surface,
                padding: space[12],
                gap: space[8],
                flexShrink: 0,
              }}
            >
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space[8],
                }}
              >
                <Label variant="caption" mono weight={weight.medium} lines={1}>
                  {annotationHeader()}
                </Label>
                <If when={access().writable}>
                  <Label variant="caption" tone="muted" lines={1}>
                    {uiText("artifactAnnotateTo", {
                      name: (
                        access() as Extract<
                          ReturnType<typeof access>,
                          { writable: true }
                        >
                      ).recipientName,
                    })}
                  </Label>
                </If>
              </View>

              <If when={staleAnnotation()}>
                <View role="alert" testID="artifact-annotation-stale">
                  <WarningLine
                    text={uiText("artifactAnnotateStale", {
                      current: latestVersion(),
                      annotated: draft().annotatedVersion,
                    })}
                  />
                </View>
              </If>

              <If when={!access().writable}>
                <View role="alert">
                  <WarningLine
                    text={artifactAnnotationBlockedText(
                      (
                        access() as Extract<
                          ReturnType<typeof access>,
                          { writable: false }
                        >
                      ).reason,
                    )}
                  />
                </View>
              </If>

              <If when={sendError() !== ""}>
                <View role="alert">
                  <Label variant="caption" tone="red">
                    {sendError()}
                  </Label>
                </View>
              </If>

              <Field
                label={uiText("artifactAnnotateLabel")}
                placeholder={uiText("artifactAnnotatePlaceholder")}
                compact
                value={draft().feedback}
                readonly={sending()}
                onChange={(value) => {
                  annotation.update((prev) =>
                    prev ? { ...prev, feedback: value } : prev,
                  );
                }}
                onSubmit={() => void sendAnnotation()}
              />

              <View
                style={{
                  ...row,
                  alignItems: "center",
                  justifyContent: "flex-end",
                  gap: space[8],
                  flexWrap: "wrap",
                }}
              >
                <If
                  when={(() => {
                    const a = access();
                    return a.writable && a.kind === "task" && a.workerBusy;
                  })()}
                >
                  <View style={{ marginRight: "auto" }}>
                    <Segmented<"steer" | "queue">
                      options={[
                        { value: "steer", label: uiText("sendModeSteer") },
                        { value: "queue", label: uiText("sendModeQueue") },
                      ]}
                      value={delivery()}
                      onChange={delivery.set}
                      height={control.sm}
                      labelVariant="caption"
                      subtle
                      boldActive
                    />
                  </View>
                </If>
                <Button
                  label={uiText("cancel")}
                  exit
                  tone="ghost"
                  size={control.md}
                  disabled={sending()}
                  onPress={() => {
                    annotation.set(undefined);
                    diffAnchor.set(undefined);
                    sendError.set("");
                  }}
                />
                <Button
                  label={uiText(
                    sending()
                      ? "artifactAnnotateSending"
                      : "artifactAnnotateSend",
                  )}
                  icon="arrowUp"
                  tone="primary"
                  size={control.md}
                  busy={sending()}
                  disabled={
                    sending() ||
                    !access().writable ||
                    draft().feedback.trim() === ""
                  }
                  onPress={() => void sendAnnotation()}
                />
              </View>
            </View>
          );
        }}
      </If>

      {/* Export to workspace dialog */}
      <If when={exportOpen() && exportOverwritePath() === undefined}>
        <FieldDialog
          title={uiText("artifactExportToWorkspace")}
          label={uiText("artifactExportPathLabel")}
          value={exportPath()}
          phone={phone()}
          busy={exporting()}
          valid={exportPath().trim().length > 0}
          saveLabel={uiText("artifactExportConfirm")}
          error={exportError() || undefined}
          selectAll
          onChange={exportPath.set}
          onSave={() => void submitExportToWorkspace(false)}
          onClose={() => exportOpen.set(false)}
        />
      </If>
      <If when={exportOverwritePath()}>
        {(conflictPath) => (
          <ConfirmDialog
            title={uiText("artifactExportOverwriteTitle")}
            description={uiText("artifactExportOverwriteBody", {
              path: conflictPath(),
            })}
            confirmLabel={uiText("artifactExportOverwriteConfirm")}
            tone="danger"
            phone={phone()}
            busy={exporting()}
            onConfirm={() => void submitExportToWorkspace(true)}
            onClose={() => exportOverwritePath.set(undefined)}
          />
        )}
      </If>
      {saver.writer()}
    </View>
  );
}

function MetaRow(props: { label: string; value: string; mono?: boolean }) {
  return (
    <View style={{ ...row, alignItems: "baseline", gap: space[8] }}>
      <Label
        variant="caption"
        tone="muted"
        style={{ width: metaLabelWidth, flexShrink: 0 }}
      >
        {props.label}
      </Label>
      <Selectable style={{ flex: 1, minWidth: 0 }}>
        <Label variant="small" mono={props.mono} lines={2}>
          {props.value}
        </Label>
      </Selectable>
    </View>
  );
}

export function CenterArtifactTabView(props: {
  tab: CenterArtifactTab;
  controller: CenterTabsController;
  active: () => boolean;
  conversationId?: string | undefined;
  taskId?: string | undefined;
  workspaceTarget?: WorkspaceTarget | undefined;
  onDraftPrompt?: (text: string) => void;
}) {
  const dirty = signal(false);
  let discard: (() => void) | undefined;

  props.controller.hooks.hasArtifactDraft.set(props.tab.id, () => dirty());
  props.controller.hooks.discardArtifactDraft.set(props.tab.id, () =>
    discard?.(),
  );
  cleanup(() => {
    props.controller.hooks.hasArtifactDraft.delete(props.tab.id);
    props.controller.hooks.discardArtifactDraft.delete(props.tab.id);
  });

  return (
    <ArtifactViewer
      artifactId={props.tab.artifactId}
      initialVersion={props.tab.version}
      initialMode={props.tab.mode}
      initialDiffFrom={props.tab.diffFromVersion}
      initialTitle={props.tab.title}
      jumpSeq={() => props.tab.jumpSeq}
      active={props.active}
      conversationId={props.conversationId}
      taskId={props.taskId}
      workspaceTarget={props.workspaceTarget}
      onDraftChange={dirty.set}
      onDiscardRegister={(fn) => {
        discard = fn;
      }}
      onDeleted={() => props.controller.remove(props.tab.id)}
      onDraftPrompt={props.onDraftPrompt}
    />
  );
}
