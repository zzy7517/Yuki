import {
  YUKI_OPENUI_LIBRARY,
  evaluateOpenUiProgram,
  isOpenUiAction,
  parseOpenUiLang,
  type GenerativeUiDiffRefResult,
  type OpenUiAction,
  type OpenUiElement,
  type WorkspaceDiffHunk,
} from "@yuki/client-contracts";
import type { JSX } from "nsh";
import {
  Clipboard,
  Scroll,
  Text,
  View,
  cleanup,
  computed,
  effect,
  openUrl,
  signal,
  untracked,
} from "nsh";
import {
  Button,
  Icon,
  Label,
  RowChevron,
  Selectable,
  SkeletonBar,
  colors,
  focusRing,
  row,
} from "../../components";
import { mix } from "../../components/palettes";
import { showToast } from "../../components/toast";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import type { OpenReference } from "../../pages/chat/workspace-links";
import type { OpenArtifactInput } from "../../services/artifacts";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { Badge } from "../../ui/badge";
import { CodeBlock } from "../../ui/code-block";
import { CheckControl } from "../../ui/selection-controls";
import { Segmented } from "../../ui/tabs";
import {
  diffInlineTokens,
  diffRowsOfHunk,
  extractAnnotations,
  openUiToMarkdown,
  parseUnifiedPatchHunks,
  type OpenUiBlock,
  type OpenUiDiffAnnotation,
  type OpenUiDiffRow,
} from "./model";

const lineNumberWidth = 32;
const signWidth = 16;
const diffMaxHeight = 420;
const diffSkeletonHeight = 96;
const tableCellMinWidth = 96;

type UiBadgeTone = "neutral" | "blue" | "green" | "warning" | "red";

function mapTone(tone: unknown): UiBadgeTone {
  switch (tone) {
    case "info":
      return "blue";
    case "success":
      return "green";
    case "warning":
      return "warning";
    case "danger":
      return "red";
    default:
      return "neutral";
  }
}

function toneBorderColor(
  c: ReturnType<ReturnType<typeof colors>>,
  tone: unknown,
): string {
  switch (tone) {
    case "info":
      return c.blue;
    case "success":
      return c.green;
    case "warning":
      return c.warning;
    case "danger":
      return c.red;
    default:
      return c.border;
  }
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
    for (const item of action) runAction(item, handlers);
    return;
  }
  if (!isOpenUiAction(action)) return;
  const a: OpenUiAction = action;
  switch (a.name) {
    case "@Set": {
      const name = typeof a.args[0] === "string" ? a.args[0] : "";
      if (name) handlers.setState(name, a.args[1] ?? null);
      break;
    }
    case "@Toggle": {
      const name = typeof a.args[0] === "string" ? a.args[0] : "";
      if (name) handlers.toggleState(name);
      break;
    }
    case "@Reset": {
      const name = typeof a.args[0] === "string" ? a.args[0] : "";
      if (name) handlers.resetState(name);
      break;
    }
    case "@OpenDiff":
    case "@OpenFile": {
      const path = typeof a.args[0] === "string" ? a.args[0].trim() : "";
      const line =
        typeof a.args[1] === "number" &&
        Number.isFinite(a.args[1]) &&
        a.args[1] >= 1
          ? Math.trunc(a.args[1])
          : undefined;
      if (path) {
        handlers.onOpenFile?.(line === undefined ? { path } : { path, line });
      }
      break;
    }
    case "@ToAssistant": {
      const text = typeof a.args[0] === "string" ? a.args[0].trim() : "";
      if (text) handlers.onDraft?.(text);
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
      const url = typeof a.args[0] === "string" ? a.args[0].trim() : "";
      if (/^https?:\/\//i.test(url)) {
        openUrl(url);
      }
      break;
    }
    default:
      break;
  }
}

function AnnotationCard(props: { annotation: OpenUiDiffAnnotation }) {
  const c = colors();
  return (
    <View
      testID={`openui-annotation-${String(props.annotation.line)}`}
      style={{
        marginHorizontal: space[8],
        marginVertical: space[4],
        paddingHorizontal: space[12],
        paddingVertical: space[8],
        gap: space[4],
        borderRadius: radius.md,
        borderWidth: border.hair,
        borderLeftWidth: border.thick,
        borderColor: c().border,
        borderLeftColor: toneBorderColor(c(), props.annotation.tone),
        backgroundColor: c().canvas,
      }}
    >
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          flexWrap: "wrap",
        }}
      >
        <Badge
          label={props.annotation.label || uiText("openUiNote")}
          tone={mapTone(props.annotation.tone)}
          size="caption"
        />
        <If when={props.annotation.line > 0}>
          <Label variant="caption" mono tone="faint">
            {`L${String(props.annotation.line)}`}
          </Label>
        </If>
      </View>
      <If when={Boolean(props.annotation.body)}>
        <Selectable>
          <Label variant="small" tone="mutedInk">
            {props.annotation.body}
          </Label>
        </Selectable>
      </If>
    </View>
  );
}

function InlineDiffRow(props: { line: OpenUiDiffRow }) {
  const c = colors();
  const tokens = computed(() => diffInlineTokens(props.line));
  const added = () => props.line.sign === "+";
  const removed = () => props.line.sign === "-";
  return (
    <View
      style={{
        ...row,
        alignItems: "baseline",
        gap: space[8],
        minHeight: space[20],
        paddingRight: space[8],
        borderLeftWidth: props.line.sign ? border.thick : 0,
        paddingLeft: props.line.sign ? space[4] : space[4] + border.thick,
        borderColor: added() ? c().green : c().red,
        backgroundColor: added()
          ? c().greenFill // design-value: diff addition line tint matching WorkspaceDiff
          : removed()
            ? c().redFill // design-value: diff deletion line tint matching WorkspaceDiff
            : undefined,
      }}
    >
      <Label
        variant="caption"
        mono
        tone="faint"
        style={{
          width: lineNumberWidth,
          textAlign: "right",
          flexShrink: 0,
          userSelect: "none",
        }}
      >
        {props.line.old === null ? "" : String(props.line.old)}
      </Label>
      <Label
        variant="caption"
        mono
        tone="faint"
        style={{
          width: lineNumberWidth,
          textAlign: "right",
          flexShrink: 0,
          userSelect: "none",
        }}
      >
        {props.line.new === null ? "" : String(props.line.new)}
      </Label>
      <Label
        variant="small"
        mono
        weight={weight.strong}
        tone={added() ? "green" : removed() ? "red" : "faint"}
        style={{ width: signWidth, flexShrink: 0, userSelect: "none" }}
      >
        {props.line.sign || " "}
      </Label>
      <Selectable style={{ flex: 1, minWidth: 0 }}>
        <Label variant="small" mono style={{ flex: 1, minWidth: 0 }}>
          <If when={tokens()} else={props.line.text || " "}>
            {(parts) => (
              <Each of={parts()} key="index">
                {(part) => (
                  <Text
                    style={
                      part().added || part().removed
                        ? {
                            color: added() ? c().green : c().red,
                            backgroundColor: mix(
                              added() ? c().green : c().red,
                              // design-value: inline word-diff highlight matching WorkspaceDiff
                              added() ? c().greenFill : c().redFill,
                              0.18,
                            ),
                          }
                        : undefined
                    }
                  >
                    {part().value}
                  </Text>
                )}
              </Each>
            )}
          </If>
        </Label>
      </Selectable>
    </View>
  );
}

function InlineDiffBlock(props: {
  file: string;
  hunks: readonly WorkspaceDiffHunk[];
  plus: number;
  minus: number;
  summary?: string;
  annotations: readonly OpenUiDiffAnnotation[];
  onOpenFile?: OpenReference;
}) {
  const c = colors();
  const anchored = computed(() => {
    const byLine = new Map<number, OpenUiDiffAnnotation[]>();
    const hunkLevel: OpenUiDiffAnnotation[] = [];
    for (const ann of props.annotations) {
      if (ann.line <= 0) {
        hunkLevel.push(ann);
      } else {
        const list = byLine.get(ann.line) ?? [];
        list.push(ann);
        byLine.set(ann.line, list);
      }
    }
    return { byLine, hunkLevel };
  });

  const renderedLines = computed(() => {
    const entries = props.hunks.map((hunk) => {
      const rows = diffRowsOfHunk(hunk);
      return { hunk, rows };
    });
    // Prefer anchoring an annotation to its new-file line once; fall back to old-file line
    // only when no row in the hunk carries that new-file line (e.g. a pure deletion).
    const placed = new Set<number>();
    const rowAnnotations = new Map<string, OpenUiDiffAnnotation[]>();
    const newLineOwners = new Map<number, string>();
    const oldLineOwners = new Map<number, string>();
    entries.forEach((entry, hIdx) => {
      entry.rows.forEach((r, rIdx) => {
        const key = `${String(hIdx)}:${String(rIdx)}`;
        if (r.new !== null && !newLineOwners.has(r.new)) {
          newLineOwners.set(r.new, key);
        }
        if (r.old !== null && !oldLineOwners.has(r.old)) {
          oldLineOwners.set(r.old, key);
        }
      });
    });
    const unanchored: OpenUiDiffAnnotation[] = [];
    for (const [line, list] of anchored().byLine) {
      const owner = newLineOwners.get(line) ?? oldLineOwners.get(line);
      if (owner) {
        const existing = rowAnnotations.get(owner) ?? [];
        existing.push(...list);
        rowAnnotations.set(owner, existing);
        placed.add(line);
      } else {
        unanchored.push(...list);
      }
    }
    return { entries, rowAnnotations, unanchored };
  });

  const firstLine = () => props.hunks[0]?.newStart ?? 1;

  return (
    <View
      testID={`openui-diff-${props.file}`}
      style={{
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.md,
        backgroundColor: c().surface,
        overflow: "hidden",
      }}
    >
      <View
        style={{
          ...row,
          alignItems: "center",
          justifyContent: "space-between",
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[8],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().canvas,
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
          <Icon name="file" size={icon.sm} tone="muted" />
          <Label
            variant="small"
            mono
            weight={weight.medium}
            lines={1}
            style={{ flex: 1, minWidth: 0 }}
          >
            {props.file}
          </Label>
          <If when={props.plus > 0}>
            <Label variant="caption" mono tone="green">
              {`+${String(props.plus)}`}
            </Label>
          </If>
          <If when={props.minus > 0}>
            <Label variant="caption" mono tone="red">
              {`-${String(props.minus)}`}
            </Label>
          </If>
        </View>
        <If when={Boolean(props.onOpenFile)}>
          <Button
            label={uiText("openUiOpenFile")}
            icon="external"
            tone="ghost"
            size={control.sm}
            iconSize={icon.sm}
            labelVariant="caption"
            onPress={() =>
              props.onOpenFile?.({ path: props.file, line: firstLine() })
            }
          />
        </If>
      </View>

      <If when={Boolean(props.summary)}>
        <View
          style={{
            paddingHorizontal: space[12],
            paddingVertical: space[8],
            borderBottomWidth: border.hair,
            borderColor: c().border,
          }}
        >
          <Label variant="small" tone="mutedInk">
            {props.summary ?? ""}
          </Label>
        </View>
      </If>

      <Each of={anchored().hunkLevel} key="index">
        {(ann) => <AnnotationCard annotation={ann()} />}
      </Each>

      <Scroll style={{ maxHeight: diffMaxHeight }}>
        <View style={{ paddingVertical: space[4] }}>
          <Each of={renderedLines().entries} key="index">
            {(entry, hIdx) => (
              <View>
                <If when={Boolean(entry().hunk.heading)}>
                  <View
                    style={{
                      paddingHorizontal: space[12],
                      paddingVertical: space[4],
                    }}
                  >
                    <Label variant="caption" mono tone="faint">
                      {`@@ -${String(entry().hunk.oldStart)},${String(entry().hunk.oldLines)} +${String(entry().hunk.newStart)},${String(entry().hunk.newLines)} @@ ${entry().hunk.heading}`}
                    </Label>
                  </View>
                </If>
                <Each of={entry().rows} key="index">
                  {(lineRow, rIdx) => {
                    const matched = () =>
                      renderedLines().rowAnnotations.get(
                        `${String(hIdx())}:${String(rIdx())}`,
                      ) ?? [];
                    return (
                      <View>
                        <InlineDiffRow line={lineRow()} />
                        <Each of={matched()} key="index">
                          {(ann) => <AnnotationCard annotation={ann()} />}
                        </Each>
                      </View>
                    );
                  }}
                </Each>
              </View>
            )}
          </Each>
        </View>
      </Scroll>

      <Each of={renderedLines().unanchored} key="index">
        {(ann) => <AnnotationCard annotation={ann()} />}
      </Each>
    </View>
  );
}

function LiveDiffRefBlock(props: {
  file: string;
  hunkIndex?: number;
  fromLine?: number;
  toLine?: number;
  summary?: string;
  annotations: readonly OpenUiDiffAnnotation[];
  conversationId?: string;
  onOpenFile?: OpenReference;
}) {
  const host = useHost();
  const c = colors();
  const loading = signal(false);
  const error = signal<string | undefined>(undefined);
  const resolved = signal<GenerativeUiDiffRefResult | undefined>(undefined);

  let activeReq = 0;
  let disposed = false;
  cleanup(() => {
    disposed = true;
    activeReq += 1;
  });

  effect(() => {
    const file = props.file;
    const convId = props.conversationId;
    const hunkIndex = props.hunkIndex;
    const fromLine = props.fromLine;
    const toLine = props.toLine;
    if (!file || !host.can("generativeUi.resolveDiff")) {
      return;
    }
    const req = ++activeReq;
    untracked(() => {
      loading.set(true);
      error.set(undefined);
      void (
        host.call as (
          target: string,
          action: string,
          args: Record<string, unknown>,
        ) => Promise<GenerativeUiDiffRefResult>
      )("generativeUi", "resolveDiff", {
        file,
        ...(convId ? { conversationId: convId } : {}),
        ...(hunkIndex !== undefined ? { hunkIndex } : {}),
        ...(fromLine !== undefined ? { fromLine } : {}),
        ...(toLine !== undefined ? { toLine } : {}),
      })
        .then((res) => {
          if (!disposed && req === activeReq) resolved.set(res);
        })
        .catch((err) => {
          if (!disposed && req === activeReq) error.set(problemText(err));
        })
        .finally(() => {
          if (!disposed && req === activeReq) loading.set(false);
        });
    });
  });

  return (
    <View>
      <If when={loading()}>
        <SkeletonBar width="100%" height={diffSkeletonHeight} />
      </If>
      <If when={!loading() && Boolean(resolved())}>
        <If
          when={(resolved()?.hunks.length ?? 0) > 0}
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
              <Label variant="small" mono weight={weight.medium}>
                {props.file}
              </Label>
              <Label variant="caption" tone="muted">
                {uiText("openUiDiffEmpty")}
              </Label>
              <Each of={props.annotations} key="index">
                {(ann) => <AnnotationCard annotation={ann()} />}
              </Each>
            </View>
          }
        >
          <InlineDiffBlock
            file={resolved()?.file ?? props.file}
            hunks={resolved()?.hunks ?? []}
            plus={resolved()?.plus ?? 0}
            minus={resolved()?.minus ?? 0}
            summary={props.summary}
            annotations={props.annotations}
            onOpenFile={props.onOpenFile}
          />
        </If>
      </If>
      <If when={!loading() && !resolved()}>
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
          <View
            style={{
              ...row,
              alignItems: "center",
              justifyContent: "space-between",
              gap: space[8],
            }}
          >
            <Label variant="small" mono weight={weight.medium}>
              {props.file}
            </Label>
            <If when={Boolean(props.onOpenFile)}>
              <Button
                label={uiText("openUiOpenFile")}
                icon="external"
                tone="ghost"
                size={control.sm}
                iconSize={icon.sm}
                labelVariant="caption"
                onPress={() => props.onOpenFile?.({ path: props.file })}
              />
            </If>
          </View>
          <Label variant="caption" tone="muted">
            {error() ?? uiText("openUiDiffUnavailable")}
          </Label>
          <Each of={props.annotations} key="index">
            {(ann) => <AnnotationCard annotation={ann()} />}
          </Each>
        </View>
      </If>
    </View>
  );
}

function SectionNode(props: {
  title: string;
  description?: string;
  badge?: string;
  defaultCollapsed: boolean;
  children: () => JSX.Element;
}) {
  const c = colors();
  const collapsed = signal(props.defaultCollapsed);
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
        accessibilityState={{ expanded: !collapsed() }}
        onPress={() => collapsed.set(!collapsed())}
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
        <RowChevron open={!collapsed()} />
      </View>
      <If when={!collapsed()}>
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

function TabsNode(props: {
  tabs: readonly { id: string; label: string; children: unknown }[];
  defaultTab?: string;
  renderChildren: (children: unknown) => JSX.Element;
}) {
  const active = signal(props.defaultTab ?? props.tabs[0]?.id ?? "");
  const options = computed(() =>
    props.tabs.map((t) => ({ value: t.id, label: t.label })),
  );
  const current = computed(
    () => props.tabs.find((t) => t.id === active()) ?? props.tabs[0],
  );
  return (
    <View style={{ gap: space[8] }}>
      <Segmented
        options={options()}
        value={current()?.id ?? ""}
        subtle
        onChange={(next) => active.set(next)}
      />
      <If when={current()}>
        {(tab) => (
          <View style={{ gap: space[8] }}>
            {props.renderChildren(tab().children)}
          </View>
        )}
      </If>
    </View>
  );
}

function ChecklistNode(props: {
  title?: string;
  items: readonly string[];
  submitLabel?: string;
  onDraft?: (text: string) => void;
}) {
  const c = colors();
  const checked = signal<Record<number, boolean>>({});
  const selectedItems = computed(() =>
    props.items.filter((_, idx) => Boolean(checked()[idx])),
  );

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
              checked={Boolean(checked()[idx()])}
              size={icon.md}
              onChange={(next) => checked.set({ ...checked(), [idx()]: next })}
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
            label={props.submitLabel || uiText("openUiSendChecked")}
            tone="primary"
            size={control.sm}
            onPress={() => {
              const summary = selectedItems()
                .map((s) => `- ${s}`)
                .join("\n");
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
 * Renders directly in the chat message with Tone UI tokens, reactive `$state`,
 * inline code diffs with per-line modification annotations, and live workspace DiffRef.
 */
export function OpenUiView(props: {
  value: OpenUiBlock;
  conversationId?: string;
  messageId?: string;
  onDraft?: (text: string) => void;
  onOpenFile?: OpenReference;
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
}) {
  const host = useHost();
  const c = colors();
  const stateOverrides = signal<Record<string, unknown>>({});
  const showSource = signal(false);
  const savingArtifact = signal(false);

  const parsed = computed(() =>
    parseOpenUiLang(props.value.code, { streaming: props.value.streaming }),
  );
  const initialEval = computed(() =>
    evaluateOpenUiProgram(parsed(), YUKI_OPENUI_LIBRARY, {
      streaming: props.value.streaming,
    }),
  );
  const evaluated = computed(() =>
    evaluateOpenUiProgram(parsed(), YUKI_OPENUI_LIBRARY, {
      stateOverrides: stateOverrides(),
      streaming: props.value.streaming,
    }),
  );
  const renderItems = computed(() => {
    const root = evaluated().root;
    if (!root) return [];
    return [
      {
        rev: JSON.stringify([
          props.value.code,
          props.value.streaming,
          stateOverrides(),
        ]),
        node: root,
      },
    ];
  });

  const handlers: ActionHandlers = {
    onOpenFile: props.onOpenFile,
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

  const canSaveArtifact = () =>
    !props.value.streaming &&
    Boolean(props.conversationId) &&
    host.can("artifacts.create");

  async function saveAsArtifact() {
    if (savingArtifact() || !props.conversationId) return;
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

  const renderList = (children: unknown): JSX.Element => {
    const items = Array.isArray(children)
      ? children.filter(
          (x): x is OpenUiElement =>
            typeof x === "object" &&
            x !== null &&
            (x as { kind?: unknown }).kind === "element",
        )
      : [];
    return (
      <>
        <Each of={items} key="index">
          {(child) => renderNode(child())}
        </Each>
      </>
    );
  };

  const renderNode = (el: OpenUiElement): JSX.Element => {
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
                      tone={mapTone(p.tone)}
                      size="caption"
                    />
                  </If>
                </View>
                <If when={props.value.streaming}>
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
            <View style={{ gap: space[8] }}>{renderList(p.children)}</View>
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
            {renderList(p.children)}
          </View>
        );
      }

      case "Section":
        return (
          <SectionNode
            title={String(p.title ?? "")}
            description={
              typeof p.description === "string" ? p.description : undefined
            }
            badge={typeof p.badge === "string" ? p.badge : undefined}
            defaultCollapsed={p.collapsed === true}
          >
            {() => renderList(p.children)}
          </SectionNode>
        );

      case "Tabs": {
        const rawTabs = Array.isArray(p.items) ? p.items : [];
        const tabs = rawTabs
          .filter(
            (x): x is OpenUiElement =>
              typeof x === "object" &&
              x !== null &&
              (x as { kind?: unknown }).kind === "element" &&
              (x as { type?: unknown }).type === "Tab",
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
        if (tabs.length === 0) return <View />;
        return (
          <TabsNode
            tabs={tabs}
            defaultTab={
              typeof p.defaultTab === "string" ? p.defaultTab : undefined
            }
            renderChildren={renderList}
          />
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
            {renderList(p.children)}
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
            onOpenFile={props.onOpenFile}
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
            onOpenFile={props.onOpenFile}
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
              tone={mapTone(p.tone)}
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
            tone={mapTone(p.tone)}
            size="small"
          />
        );

      case "Metric":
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
                    mapTone(p.tone) === "neutral"
                      ? "muted"
                      : mapTone(p.tone) === "warning"
                        ? "warningInk"
                        : (mapTone(p.tone) as "blue" | "green" | "red")
                  }
                >
                  {String(p.delta ?? "")}
                </Label>
              </If>
            </View>
          </View>
        );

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
            onDraft={props.onDraft}
          />
        );
      }

      case "ActionBar":
        return (
          <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
            {renderList(p.actions)}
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
            onPress={() => runAction(p.action, handlers)}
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
        <If
          when={
            Object.keys(initialEval().state).length > 0 &&
            Object.keys(stateOverrides()).length > 0
          }
        >
          <Button
            label={uiText("openUiResetState")}
            tone="ghost"
            size={control.sm}
            labelVariant="caption"
            onPress={() => stateOverrides.set({})}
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
          onPress={() => showSource.set(!showSource())}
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
            when={props.value.streaming}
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
          {(item) => renderNode(item().node)}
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
