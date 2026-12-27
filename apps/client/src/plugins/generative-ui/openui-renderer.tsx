import {
  Button,
  Label,
  Selectable,
  colors,
  focusRing,
  row,
  border,
  control,
  icon,
  radius,
  space,
  weight,
  Badge,
  CodeBlock,
  CheckControl,
  Segmented,
  RowChevron,
} from "../../ui";
import {
  YUKI_OPENUI_LIBRARY,
  evaluateOpenUiProgram,
  isOpenUiAction,
  isOpenUiElement,
  type OpenUiAction,
  type OpenUiElement,
} from "@yuki/client-contracts";
import {
  type JSX,
  Clipboard,
  View,
  cleanup,
  computed,
  effect,
  openUrl,
  signal,
  untracked,
} from "nsh";

import { SkeletonBar } from "../../components";
import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import type { OpenReference } from "../../pages/chat/workspace-links";
import type { OpenArtifactInput } from "../../services/artifacts";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";

import {
  AnnotationCard,
  InlineDiffBlock,
  LiveDiffRefBlock,
  mapUiTone,
  toneBorderColor,
} from "./diff-view";
import {
  evaluateOpenUiCached,
  extractAnnotations,
  openUiToMarkdown,
  parseOpenUiCached,
  parseUnifiedPatchHunks,
  type OpenUiBlock,
} from "./model";

const STREAM_INTERVAL_MS = 120;
const MAX_DRAFT_CHARS = 8192;
const diffSkeletonHeight = 96;
const tableCellMinWidth = 96;
const CONTROL_CHAR = /[\x00-\x1f]/u;

/** Reject traversal, absolute paths, and `.git` segments before handing a model path to the workspace opener. */
export function sanitizeWorkspacePath(raw: string): string | undefined {
  const cleaned = raw.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  if (
    cleaned === "" ||
    cleaned.startsWith("/") ||
    /^[a-zA-Z]:\//u.test(cleaned) ||
    CONTROL_CHAR.test(cleaned)
  ) {
    return undefined;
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
    return undefined;
  }
  return cleaned;
}

interface ActionHandlers {
  onOpenFile?: OpenReference;
  onDraft?: (text: string) => void;
  setState: (name: string, value: unknown) => void;
  toggleState: (name: string) => void;
  resetState: (name: string) => void;
}

function runAction(action: unknown, handlers: ActionHandlers): void {
  if (Array.isArray(action)) {
    for (const item of action) {
      runAction(item, handlers);
    }
    return;
  }
  if (!isOpenUiAction(action)) {
    return;
  }
  const a: OpenUiAction = action;
  switch (a.name) {
    case "@Set": {
      const name = typeof a.args[0] === "string" ? a.args[0] : "";
      if (name) {
        handlers.setState(name, a.args[1] ?? null);
      }
      break;
    }
    case "@Toggle": {
      const name = typeof a.args[0] === "string" ? a.args[0] : "";
      if (name) {
        handlers.toggleState(name);
      }
      break;
    }
    case "@Reset": {
      const name = typeof a.args[0] === "string" ? a.args[0] : "";
      if (name) {
        handlers.resetState(name);
      }
      break;
    }
    case "@OpenDiff":
    case "@OpenFile": {
      const rawPath = typeof a.args[0] === "string" ? a.args[0] : "";
      const path = sanitizeWorkspacePath(rawPath);
      const line =
        typeof a.args[1] === "number" &&
        Number.isFinite(a.args[1]) &&
        a.args[1] >= 1
          ? Math.trunc(a.args[1])
          : undefined;
      if (path !== undefined && path !== "") {
        handlers.onOpenFile?.(line === undefined ? { path } : { path, line });
      }
      break;
    }
    case "@ToAssistant": {
      const text = typeof a.args[0] === "string" ? a.args[0].trim() : "";
      if (text && text.length <= MAX_DRAFT_CHARS) {
        handlers.onDraft?.(text);
      }
      break;
    }
    case "@Copy": {
      const text = typeof a.args[0] === "string" ? a.args[0] : "";
      if (text) {
        void Clipboard.writeText(text).then(() => {
          showToast({ title: uiText("copied") });
        });
      }
      break;
    }
    case "@OpenUrl": {
      const raw = typeof a.args[0] === "string" ? a.args[0].trim() : "";
      try {
        const parsed = new URL(raw);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          openUrl(parsed.href);
        }
      } catch {
        // Ignore malformed URLs safely.
      }
      break;
    }
    default:
      break;
  }
}

function SectionNode(props: {
  title: string;
  description?: string;
  badge?: string;
  collapsed: boolean;
  onToggle: () => void;
  children: () => JSX.Element;
}): JSX.Element {
  const c = colors();
  return (
    <View
      style={{
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.md,
        backgroundColor: c().surface,
      }}
    >
      <View
        role="button"
        focusable
        accessibilityLabel={props.title}
        accessibilityState={{ expanded: !props.collapsed }}
        onPress={props.onToggle}
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          ...row,
          alignItems: "center",
          justifyContent: "space-between",
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[8],
          cursor: "pointer",
        }}
      >
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <View
            style={{
              ...row,
              alignItems: "center",
              gap: space[8],
              flexWrap: "wrap",
            }}
          >
            <Label variant="small" weight={weight.strong}>
              {props.title}
            </Label>
            <If when={Boolean(props.badge)}>
              <Badge label={props.badge ?? ""} size="caption" />
            </If>
          </View>
          <If when={Boolean(props.description)}>
            <Label variant="caption" tone="muted">
              {props.description ?? ""}
            </Label>
          </If>
        </View>
        <RowChevron open={!props.collapsed} />
      </View>
      <If when={!props.collapsed}>
        <View
          style={{
            paddingHorizontal: space[12],
            paddingBottom: space[12],
            paddingTop: space[8],
            gap: space[8],
            borderTopWidth: border.hair,
            borderColor: c().border,
          }}
        >
          {props.children()}
        </View>
      </If>
    </View>
  );
}

function ChecklistNode(props: {
  title?: string;
  items: readonly string[];
  submitLabel?: string;
  checkedMap: Readonly<Record<number, boolean>>;
  onToggleItem: (index: number, next: boolean) => void;
  onDraft?: (text: string) => void;
}): JSX.Element {
  const c = colors();
  const selectedItems = (): string[] =>
    props.items.filter((_, idx) => Boolean(props.checkedMap[idx]));

  return (
    <View
      style={{
        padding: space[12],
        gap: space[8],
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.md,
        backgroundColor: c().surface,
      }}
    >
      <If when={Boolean(props.title)}>
        <Label variant="small" weight={weight.strong}>
          {props.title ?? ""}
        </Label>
      </If>
      <Each of={props.items} key="index">
        {(item, idx) => (
          <View style={{ ...row, alignItems: "center", gap: space[8] }}>
            <CheckControl
              label={item()}
              checked={Boolean(props.checkedMap[idx()])}
              size={icon.md}
              onChange={(next) => {
                props.onToggleItem(idx(), next);
              }}
            />
            <Label variant="small" style={{ flex: 1, minWidth: 0 }}>
              {item()}
            </Label>
          </View>
        )}
      </Each>
      <If when={Boolean(props.onDraft) && selectedItems().length > 0}>
        <View style={{ ...row, justifyContent: "flex-end" }}>
          <Button
            label={(props.submitLabel ?? "") || uiText("openUiSendChecked")}
            tone="primary"
            size={control.sm}
            onPress={() => {
              const summary = selectedItems()
                .map((s) => `- ${s}`)
                .join("\n")
                .slice(0, MAX_DRAFT_CHARS);
              props.onDraft?.(summary);
            }}
          />
        </View>
      </If>
    </View>
  );
}

/**
 * Native `nsh` renderer for Yuki's OpenUI Lang (`render_ui`) tool blocks.
 * - Throttles streaming parses at 120ms to avoid main-thread churn.
 * - Preserves Section collapse, Tab selection, Checklist state, and DiffRef cache across `$state` toggles.
 * - Renders inline code diffs with per-line modification annotations and live workspace DiffRef.
 */
export function OpenUiView(props: {
  value: OpenUiBlock;
  conversationId?: string;
  messageId?: string;
  nearViewport?: () => boolean;
  onDraft?: (text: string) => void;
  onOpenFile?: OpenReference;
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
}): JSX.Element {
  const host = useHost();
  const c = colors();

  // Persistent per-card interactive state (survives `$state` re-evaluations).
  const stateOverrides = signal<Record<string, unknown>>({});
  const sectionCollapsed = signal<Record<string, boolean>>({});
  const activeTabs = signal<Record<string, string>>({});
  const checklistState = signal<Record<string, Record<number, boolean>>>({});

  const showSource = signal(false);
  const savingArtifact = signal(false);

  // Throttled streaming snapshot (mirrors `widget.tsx` 120ms cadence).
  const liveSnapshot = signal<{ code: string; streaming: boolean }>({
    code: props.value.code,
    streaming: props.value.streaming,
  });
  let streamTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    clearTimeout(streamTimer);
  });
  effect(() => {
    const code = props.value.code;
    const streaming = props.value.streaming;
    untracked(() => {
      const current = liveSnapshot();
      if (current.code === code && current.streaming === streaming) {
        return;
      }
      if (!streaming) {
        clearTimeout(streamTimer);
        streamTimer = undefined;
        liveSnapshot.set({ code, streaming: false });
      } else if (streamTimer === undefined) {
        streamTimer = setTimeout(() => {
          streamTimer = undefined;
          liveSnapshot.set({
            code: props.value.code,
            streaming: props.value.streaming,
          });
        }, STREAM_INTERVAL_MS);
      }
    });
  });

  const parsed = computed(() => {
    const snap = liveSnapshot();
    return parseOpenUiCached(snap.code, snap.streaming);
  });
  const hasStateDecls = computed(() =>
    parsed().statements.some((stmt) => stmt.isState),
  );
  const evaluated = computed(() => {
    const snap = liveSnapshot();
    const overrides = stateOverrides();
    if (!snap.streaming && Object.keys(overrides).length === 0) {
      return evaluateOpenUiCached(snap.code, parsed());
    }
    return evaluateOpenUiProgram(parsed(), YUKI_OPENUI_LIBRARY, {
      stateOverrides: overrides,
      streaming: snap.streaming,
    });
  });
  let renderRev = 0;
  const renderItems = computed(() => {
    const root = evaluated().root;
    if (!root) {
      return [];
    }
    return [
      {
        rev: String(++renderRev),
        node: root,
      },
    ];
  });

  const safeOpenFile: OpenReference | undefined = props.onOpenFile
    ? (ref) => {
        const clean = sanitizeWorkspacePath(ref.path);
        if (clean !== undefined && clean !== "") {
          props.onOpenFile?.(
            ref.line === undefined
              ? { path: clean }
              : { path: clean, line: ref.line },
          );
        }
      }
    : undefined;

  const handlers: ActionHandlers = {
    onOpenFile: safeOpenFile,
    onDraft: props.onDraft,
    setState: (name, value) => {
      stateOverrides.set({ ...stateOverrides(), [name]: value });
    },
    toggleState: (name) => {
      const current = evaluated().state[name];
      stateOverrides.set({ ...stateOverrides(), [name]: !current });
    },
    resetState: (name) => {
      const next = { ...stateOverrides() };
      delete next[name];
      stateOverrides.set(next);
    },
  };

  const canSaveArtifact = (): boolean =>
    !props.value.streaming &&
    Boolean(props.conversationId) &&
    host.can("artifacts.create");

  async function saveAsArtifact(): Promise<void> {
    if (
      savingArtifact() ||
      props.conversationId === undefined ||
      props.conversationId === ""
    ) {
      return;
    }
    savingArtifact.set(true);
    try {
      const markdown = openUiToMarkdown(
        props.value.title,
        evaluated().root,
        props.value.code,
      );
      const result = await host.call("artifacts", "create", {
        conversationId: props.conversationId,
        title: props.value.title,
        kind: "markdown",
        content: markdown,
      });
      showToast({ title: uiText("artifactSavedFromWidget") });
      props.onOpenArtifact?.({
        artifactId: result.artifact.id,
        title: result.artifact.title,
        kind: "markdown",
        version: result.version.version,
        mode: "preview",
      });
    } catch (error) {
      showToast({
        title: uiText("artifactSaveFailed"),
        body: problemText(error),
        tone: "red",
      });
    } finally {
      savingArtifact.set(false);
    }
  }

  const renderList = (children: unknown, pathPrefix: string): JSX.Element => {
    const items = Array.isArray(children)
      ? children.filter(isOpenUiElement)
      : [];
    return (
      <>
        <Each of={items} key="index">
          {(child, idx) =>
            renderNode(child(), `${pathPrefix}.${String(idx())}`)
          }
        </Each>
      </>
    );
  };

  const renderNode = (el: OpenUiElement, nodePath: string): JSX.Element => {
    const p = el.props;
    switch (el.type) {
      case "Walkthrough":
        return (
          <View
            testID="openui-walkthrough"
            style={{
              gap: space[12],
              padding: space[12],
              borderWidth: border.hair,
              borderColor: c().border,
              borderRadius: radius.lg,
              backgroundColor: c().canvas,
            }}
          >
            <View style={{ gap: space[4] }}>
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space[8],
                  flexWrap: "wrap",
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
                  <Label variant="body" weight={weight.strong}>
                    {String(p.title ?? props.value.title)}
                  </Label>
                  <If
                    when={typeof p.badge === "string" && p.badge.trim() !== ""}
                  >
                    <Badge
                      label={String(p.badge ?? "")}
                      tone={mapUiTone(p.tone)}
                      size="caption"
                    />
                  </If>
                </View>
                <If when={liveSnapshot().streaming}>
                  <Badge
                    label={uiText("openUiStreaming")}
                    tone="blue"
                    size="caption"
                  />
                </If>
              </View>
              <If
                when={typeof p.summary === "string" && p.summary.trim() !== ""}
              >
                <Selectable>
                  <Label variant="small" tone="mutedInk">
                    {String(p.summary ?? "")}
                  </Label>
                </Selectable>
              </If>
            </View>
            <View style={{ gap: space[8] }}>
              {renderList(p.children, nodePath)}
            </View>
          </View>
        );

      case "Stack": {
        const isRow = p.direction === "row";
        return (
          <View
            style={
              isRow
                ? {
                    ...row,
                    gap: space[8],
                    flexWrap: "wrap",
                    alignItems: "stretch",
                  }
                : { gap: space[8] }
            }
          >
            {renderList(p.children, nodePath)}
          </View>
        );
      }

      case "Section": {
        const isCollapsed = (): boolean =>
          sectionCollapsed()[nodePath] ?? p.collapsed === true;
        return (
          <SectionNode
            title={String(p.title ?? "")}
            description={
              typeof p.description === "string" ? p.description : undefined
            }
            badge={typeof p.badge === "string" ? p.badge : undefined}
            collapsed={isCollapsed()}
            onToggle={() => {
              sectionCollapsed.set({
                ...sectionCollapsed(),
                [nodePath]: !isCollapsed(),
              });
            }}
          >
            {() => renderList(p.children, nodePath)}
          </SectionNode>
        );
      }

      case "Tabs": {
        const rawTabs = Array.isArray(p.items) ? p.items : [];
        const tabs = rawTabs
          .filter(
            (x): x is OpenUiElement => isOpenUiElement(x) && x.type === "Tab",
          )
          .map((t, idx) => ({
            id:
              typeof t.props.id === "string"
                ? t.props.id
                : `tab-${String(idx)}`,
            label:
              typeof t.props.label === "string"
                ? t.props.label
                : `Tab ${String(idx + 1)}`,
            children: t.props.children,
          }));
        if (tabs.length === 0) {
          return <View />;
        }
        const defaultId =
          typeof p.defaultTab === "string" ? p.defaultTab : (tabs[0]?.id ?? "");
        const selectedId = (): string => activeTabs()[nodePath] ?? defaultId;
        const currentTab = (): {
          id: string;
          label: string;
          children: unknown;
        } => tabs.find((t) => t.id === selectedId()) ?? tabs[0];
        return (
          <View style={{ gap: space[8] }}>
            <Segmented
              options={tabs.map((t) => ({ value: t.id, label: t.label }))}
              value={currentTab()?.id ?? ""}
              subtle
              onChange={(next) => {
                activeTabs.set({ ...activeTabs(), [nodePath]: next });
              }}
            />
            <If when={currentTab()}>
              {(tab) => (
                <View style={{ gap: space[8] }}>
                  {renderList(tab().children, `${nodePath}:${tab().id}`)}
                </View>
              )}
            </If>
          </View>
        );
      }

      case "Card":
        return (
          <View
            style={{
              padding: space[12],
              gap: space[8],
              borderWidth: border.hair,
              borderColor: toneBorderColor(c(), p.tone),
              borderRadius: radius.md,
              backgroundColor: c().surface,
            }}
          >
            <If when={typeof p.title === "string" && p.title.trim() !== ""}>
              <Label variant="small" weight={weight.strong}>
                {String(p.title ?? "")}
              </Label>
            </If>
            <If
              when={typeof p.subtitle === "string" && p.subtitle.trim() !== ""}
            >
              <Label variant="caption" tone="muted">
                {String(p.subtitle ?? "")}
              </Label>
            </If>
            {renderList(p.children, nodePath)}
          </View>
        );

      case "DiffHunk": {
        const file = String(p.file ?? "");
        const patch = typeof p.patch === "string" ? p.patch : "";
        const startLine =
          typeof p.startLine === "number" && Number.isFinite(p.startLine)
            ? Math.trunc(p.startLine)
            : 1;
        const { hunks, plus, minus } = parseUnifiedPatchHunks(patch, startLine);
        return (
          <InlineDiffBlock
            file={file}
            hunks={hunks}
            plus={plus}
            minus={minus}
            summary={typeof p.summary === "string" ? p.summary : undefined}
            annotations={extractAnnotations(p.annotations)}
            onOpenFile={safeOpenFile}
          />
        );
      }

      case "DiffRef":
        return (
          <LiveDiffRefBlock
            file={String(p.file ?? "")}
            hunkIndex={
              typeof p.hunkIndex === "number" ? p.hunkIndex : undefined
            }
            fromLine={typeof p.fromLine === "number" ? p.fromLine : undefined}
            toLine={typeof p.toLine === "number" ? p.toLine : undefined}
            summary={typeof p.summary === "string" ? p.summary : undefined}
            annotations={extractAnnotations(p.annotations)}
            conversationId={props.conversationId}
            streaming={liveSnapshot().streaming}
            nearViewport={props.nearViewport}
            onOpenFile={safeOpenFile}
          />
        );

      case "Annotation": {
        const ann = extractAnnotations([el])[0];
        return ann ? <AnnotationCard annotation={ann} /> : <View />;
      }

      case "CodeBlock": {
        const code = typeof p.code === "string" ? p.code : "";
        const title =
          typeof p.title === "string" && p.title.trim()
            ? p.title.trim()
            : typeof p.file === "string" && p.file.trim()
              ? p.file.trim()
              : uiText("openUiCodeSnippet");
        return (
          <CodeBlock
            title={title}
            code={code}
            copyLabel={uiText("copy")}
            language={typeof p.language === "string" ? p.language : undefined}
            showLineNumbers={typeof p.startLine === "number"}
          />
        );
      }

      case "Text": {
        const variant =
          p.size === "caption"
            ? "caption"
            : p.size === "small"
              ? "small"
              : "body";
        const tone =
          p.tone === "muted"
            ? "muted"
            : p.tone === "info"
              ? "blue"
              : p.tone === "success"
                ? "green"
                : p.tone === "warning"
                  ? "warningInk"
                  : p.tone === "danger"
                    ? "red"
                    : undefined;
        return (
          <Selectable>
            <Label variant={variant} tone={tone}>
              {String(p.content ?? "")}
            </Label>
          </Selectable>
        );
      }

      case "Callout":
        return (
          <View
            style={{
              paddingHorizontal: space[12],
              paddingVertical: space[8],
              gap: space[4],
              borderRadius: radius.md,
              borderWidth: border.hair,
              borderLeftWidth: border.thick,
              borderColor: c().border,
              borderLeftColor: toneBorderColor(c(), p.tone),
              backgroundColor: c().surface,
            }}
          >
            <Badge
              label={String(p.title ?? "")}
              tone={mapUiTone(p.tone)}
              size="small"
            />
            <If when={typeof p.body === "string" && p.body.trim() !== ""}>
              <Selectable>
                <Label variant="small" tone="mutedInk">
                  {String(p.body ?? "")}
                </Label>
              </Selectable>
            </If>
          </View>
        );

      case "Badge":
        return (
          <Badge
            label={String(p.label ?? "")}
            tone={mapUiTone(p.tone)}
            size="small"
          />
        );

      case "Metric": {
        const deltaTone = mapUiTone(p.tone);
        return (
          <View
            style={{
              minWidth: tableCellMinWidth,
              paddingHorizontal: space[12],
              paddingVertical: space[8],
              gap: space[2],
              borderWidth: border.hair,
              borderColor: c().border,
              borderRadius: radius.md,
              backgroundColor: c().surface,
            }}
          >
            <Label variant="caption" tone="muted">
              {String(p.label ?? "")}
            </Label>
            <View style={{ ...row, alignItems: "baseline", gap: space[4] }}>
              <Label variant="body" mono weight={weight.strong}>
                {String(p.value ?? "")}
              </Label>
              <If when={typeof p.delta === "string" && p.delta.trim() !== ""}>
                <Label
                  variant="caption"
                  mono
                  tone={
                    deltaTone === "neutral"
                      ? "muted"
                      : deltaTone === "warning"
                        ? "warningInk"
                        : deltaTone
                  }
                >
                  {String(p.delta ?? "")}
                </Label>
              </If>
            </View>
          </View>
        );
      }

      case "Table": {
        const columns = Array.isArray(p.columns) ? p.columns.map(String) : [];
        const rows = Array.isArray(p.rows)
          ? p.rows.filter((r): r is unknown[] => Array.isArray(r))
          : [];
        return (
          <View
            style={{
              borderWidth: border.hair,
              borderColor: c().border,
              borderRadius: radius.md,
              overflow: "hidden",
              backgroundColor: c().surface,
            }}
          >
            <If when={typeof p.caption === "string" && p.caption.trim() !== ""}>
              <View
                style={{
                  paddingHorizontal: space[12],
                  paddingVertical: space[8],
                  borderBottomWidth: border.hair,
                  borderColor: c().border,
                }}
              >
                <Label variant="caption" tone="muted" weight={weight.medium}>
                  {String(p.caption ?? "")}
                </Label>
              </View>
            </If>
            <View
              style={{
                ...row,
                borderBottomWidth: border.hair,
                borderColor: c().border,
                backgroundColor: c().canvas,
                paddingHorizontal: space[12],
                paddingVertical: space[8],
                gap: space[8],
              }}
            >
              <Each of={columns} key="index">
                {(col) => (
                  <Label
                    variant="caption"
                    weight={weight.strong}
                    tone="muted"
                    style={{ flex: 1, minWidth: 0 }}
                  >
                    {col()}
                  </Label>
                )}
              </Each>
            </View>
            <Each of={rows} key="index">
              {(cells) => (
                <View
                  style={{
                    ...row,
                    borderBottomWidth: border.hair,
                    borderColor: c().border,
                    paddingHorizontal: space[12],
                    paddingVertical: space[8],
                    gap: space[8],
                  }}
                >
                  <Each of={cells()} key="index">
                    {(cell) => (
                      <Label variant="small" style={{ flex: 1, minWidth: 0 }}>
                        {String(cell() ?? "")}
                      </Label>
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </View>
        );
      }

      case "Checklist": {
        const items = Array.isArray(p.items) ? p.items.map(String) : [];
        return (
          <ChecklistNode
            title={typeof p.title === "string" ? p.title : undefined}
            items={items}
            submitLabel={
              typeof p.submitLabel === "string" ? p.submitLabel : undefined
            }
            checkedMap={checklistState()[nodePath] ?? {}}
            onToggleItem={(idx, next) => {
              checklistState.set({
                ...checklistState(),
                [nodePath]: {
                  ...(checklistState()[nodePath] ?? {}),
                  [idx]: next,
                },
              });
            }}
            onDraft={props.onDraft}
          />
        );
      }

      case "ActionBar":
        return (
          <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
            {renderList(p.actions, nodePath)}
          </View>
        );

      case "Button": {
        const tone =
          p.tone === "primary"
            ? "primary"
            : p.tone === "ghost"
              ? "ghost"
              : p.tone === "danger"
                ? "danger"
                : "plain";
        return (
          <Button
            label={String(p.label ?? "")}
            tone={tone}
            size={control.sm}
            onPress={() => {
              runAction(p.action, handlers);
            }}
          />
        );
      }

      default:
        return <View />;
    }
  };

  return (
    <View
      testID={`openui-card-${props.value.id}`}
      style={{ alignSelf: "stretch", minWidth: 0, gap: space[4] }}
    >
      <View
        style={{
          ...row,
          justifyContent: "flex-end",
          alignItems: "center",
          gap: space[4],
        }}
      >
        <If when={hasStateDecls() && Object.keys(stateOverrides()).length > 0}>
          <Button
            label={uiText("openUiResetState")}
            tone="ghost"
            size={control.sm}
            labelVariant="caption"
            onPress={() => {
              stateOverrides.set({});
            }}
          />
        </If>
        <Button
          label={
            showSource()
              ? uiText("openUiHideSource")
              : uiText("openUiViewSource")
          }
          tone="ghost"
          size={control.sm}
          labelVariant="caption"
          onPress={() => {
            showSource.set(!showSource());
          }}
        />
        <If when={canSaveArtifact()}>
          <Button
            label={
              savingArtifact()
                ? uiText("artifactSavingFromWidget")
                : uiText("artifactSaveFromWidget")
            }
            icon="artifact"
            tone="ghost"
            size={control.sm}
            iconSize={icon.sm}
            labelVariant="caption"
            busy={savingArtifact()}
            disabled={savingArtifact()}
            onPress={() => void saveAsArtifact()}
          />
        </If>
      </View>

      <If
        when={renderItems().length > 0}
        else={
          <If
            when={liveSnapshot().streaming}
            else={
              <View
                style={{
                  padding: space[12],
                  gap: space[4],
                  borderWidth: border.hair,
                  borderColor: c().border,
                  borderRadius: radius.md,
                  backgroundColor: c().surface,
                }}
              >
                <Label variant="small" tone="muted">
                  {uiText("unavailable", { title: props.value.title })}
                </Label>
              </View>
            }
          >
            <SkeletonBar width="100%" height={diffSkeletonHeight} />
          </If>
        }
      >
        <Each of={renderItems()} key={(item) => item.rev}>
          {(item) => renderNode(item().node, "0")}
        </Each>
      </If>

      <If when={showSource()}>
        <CodeBlock
          title={props.value.title}
          code={props.value.code}
          copyLabel={uiText("copy")}
          language="openui"
        />
      </If>
    </View>
  );
}
