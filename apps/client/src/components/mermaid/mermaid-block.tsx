import {
  Button,
  CloseButton,
  CopyButton,
  NativeDialog,
  Segmented,
  Selectable,
  Label,
  screenInsets,
  colors,
  fill,
  row,
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../ui";
import {
  type MermaidRenderer,
  type PreparedMermaidDiagram,
  resolveMermaidDiagram,
} from "./renderer";
import { computed, Scroll, signal, View, type JSX } from "nsh";
import { uiText } from "../../i18n";

import { sequenceDiagramRenderer } from "./sequence-view";

type ViewMode = "diagram" | "source";

const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;
const MIN_FIT_SCALE = 0.35;
const DIALOG_BAR_HEIGHT = 40;

/**
 * Default ordered list of diagram renderers. To swap in a different engine or
 * add more diagram kinds, replace or extend this list without changing the
 * Markdown adapter (`fence.ts`) or this presentation shell.
 */
export const defaultMermaidRenderers: readonly MermaidRenderer[] = [
  sequenceDiagramRenderer,
];

function diagramHeading(kind: PreparedMermaidDiagram["kind"]): string {
  return kind === "sequence"
    ? uiText("mermaidTitle")
    : uiText("mermaidSourceTitle");
}

/** Monospace selectable source view shared by fallback cards, source toggle, and fullscreen dialog. */
function MermaidSourceBody(props: { code: string }): JSX.Element {
  return (
    <Scroll
      horizontal
      style={{ width: "100%", maxWidth: "100%" }}
      contentStyle={{ padding: space[12] }}
    >
      <Selectable testID="mermaid-source-code">
        <Label variant="small" mono tone="ink">
          {props.code}
        </Label>
      </Selectable>
    </Scroll>
  );
}

/** Full-window diagram viewer with zoom controls, fit-to-screen, 2D pan/scroll, source toggle, and copy. */
function MermaidFullscreenDialog(props: {
  code: string;
  diagram: PreparedMermaidDiagram;
  open: () => boolean;
  onClose: () => void;
}): JSX.Element {
  const c = colors();
  const insets = screenInsets();
  const mode = signal<ViewMode>("diagram");
  const fitMode = signal(false);
  const manualScale = signal(1);
  const stage = signal({ width: 0, height: 0 });

  const effectiveScale = (): number => {
    if (!fitMode()) {
      return manualScale();
    }
    const { width, height } = stage();
    if (width <= 0 || height <= 0) {
      return 1;
    }
    const availW = Math.max(1, width - space[32]);
    const availH = Math.max(1, height - space[32]);
    return Math.max(
      MIN_FIT_SCALE,
      Math.min(1, availW / props.diagram.width, availH / props.diagram.height),
    );
  };

  const stepZoom = (delta: 1 | -1): void => {
    const current = effectiveScale();
    fitMode.set(false);
    if (delta > 0) {
      const next =
        ZOOM_STEPS.find((z) => z > current + 0.01) ??
        ZOOM_STEPS[ZOOM_STEPS.length - 1]!;
      manualScale.set(next);
    } else {
      const prev =
        [...ZOOM_STEPS].reverse().find((z) => z < current - 0.01) ??
        ZOOM_STEPS[0]!;
      manualScale.set(prev);
    }
  };

  const toggleFit = (): void => {
    if (fitMode()) {
      fitMode.set(false);
      manualScale.set(1);
    } else {
      fitMode.set(true);
    }
  };

  const scaledWidth = (): number =>
    Math.max(1, Math.ceil(props.diagram.width * effectiveScale()));
  const scaledHeight = (): number =>
    Math.max(1, Math.ceil(props.diagram.height * effectiveScale()));

  return (
    <If when={props.open()}>
      <NativeDialog
        animation="fade"
        accessibilityLabel={uiText("mermaidDialogTitle")}
        accessibilityDescription={uiText("mermaidDialogHint")}
        style={{ ...fill, backgroundColor: c().canvas }}
        onOpenChange={({ open }) => {
          if (!open) {
            props.onClose();
          }
        }}
      >
        <View
          testID="mermaid-fullscreen-dialog"
          style={{
            flex: 1,
            minHeight: 0,
            paddingTop: insets().top,
            paddingLeft: insets().left,
            paddingRight: insets().right,
            backgroundColor: c().surface,
          }}
        >
          <View
            style={{
              ...row,
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: space[8],
              minHeight: DIALOG_BAR_HEIGHT,
              paddingHorizontal: space[12],
              paddingVertical: space[4],
              borderBottomWidth: border.hair,
              borderColor: c().border,
              backgroundColor: c().canvas,
            }}
          >
            <Label variant="small" weight={weight.medium} tone="ink">
              {diagramHeading(props.diagram.kind)}
            </Label>
            <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
              <Segmented
                value={mode()}
                labelVariant="caption"
                options={[
                  { value: "diagram", label: uiText("mermaidViewDiagram") },
                  { value: "source", label: uiText("mermaidViewSource") },
                ]}
                onChange={(next) => {
                  mode.set(next);
                }}
              />
              <If when={mode() === "diagram"}>
                <View style={{ ...row, gap: space[4] }}>
                  <Button
                    label={uiText("mermaidZoomOut")}
                    tone="plain"
                    size={control.sm}
                    labelVariant="caption"
                    disabled={!fitMode() && manualScale() <= ZOOM_STEPS[0]}
                    onPress={() => {
                      stepZoom(-1);
                    }}
                  />
                  <Button
                    label={
                      fitMode()
                        ? uiText("mermaidZoomReset")
                        : uiText("mermaidZoomFit")
                    }
                    tone="plain"
                    size={control.sm}
                    labelVariant="caption"
                    onPress={toggleFit}
                  />
                  <Label variant="caption" tone="muted">
                    {uiText("mermaidZoomPercent", {
                      percent: Math.round(effectiveScale() * 100),
                    })}
                  </Label>
                  <Button
                    label={uiText("mermaidZoomIn")}
                    tone="plain"
                    size={control.sm}
                    labelVariant="caption"
                    disabled={
                      !fitMode() &&
                      manualScale() >= ZOOM_STEPS[ZOOM_STEPS.length - 1]!
                    }
                    onPress={() => {
                      stepZoom(1);
                    }}
                  />
                </View>
              </If>
              <CopyButton
                value={props.code}
                label={uiText("copyCode")}
                tone="plain"
                size={control.sm}
              />
              <CloseButton onPress={props.onClose} />
            </View>
          </View>

          <View
            style={{
              flex: 1,
              minHeight: 0,
              paddingBottom: insets().bottom,
              backgroundColor: c().surface,
            }}
            onLayout={({ bounds }) => {
              stage.set({
                width: bounds.size.width,
                height: bounds.size.height,
              });
            }}
          >
            <If
              when={mode() === "diagram"}
              else={
                <Scroll style={{ ...fill }} contentStyle={{ flexGrow: 1 }}>
                  <MermaidSourceBody code={props.code} />
                </Scroll>
              }
            >
              {/* Two-axis pan/scroll area for large diagrams, matching picture-viewer Lightbox. */}
              <Scroll
                style={{ ...fill }}
                contentStyle={{ flexGrow: 1, padding: space[16] }}
              >
                <Scroll horizontal contentStyle={{ flexGrow: 1 }}>
                  <View
                    style={{
                      width: scaledWidth(),
                      height: scaledHeight(),
                      overflow: "hidden",
                      borderWidth: border.hair,
                      borderColor: c().border,
                      borderRadius: radius.lg,
                      backgroundColor: c().canvas,
                    }}
                  >
                    <View
                      style={{
                        width: props.diagram.width,
                        height: props.diagram.height,
                        transformOrigin: "top left",
                        transform:
                          effectiveScale() === 1
                            ? undefined
                            : `scale(${effectiveScale()})`,
                      }}
                    >
                      {props.diagram.render()}
                    </View>
                  </View>
                </Scroll>
              </Scroll>
            </If>
          </View>
        </View>
      </NativeDialog>
    </If>
  );
}

/**
 * Presentation shell for a Mermaid fenced code block:
 * - Delegates diagram preparation to `props.renderers` (defaulting to
 *   `defaultMermaidRenderers`) once the fence is complete.
 * - Handles Diagram/Source toggle, inline horizontal scrolling, fullscreen
 *   zoomable inspection, Copy source, and safe fallback for streaming, syntax
 *   error, or unsupported diagram types.
 */
export function MermaidBlock(props: {
  code: string;
  incomplete?: boolean;
  renderers?: readonly MermaidRenderer[];
}): JSX.Element {
  const c = colors();
  const mode = signal<ViewMode>("diagram");
  const expanded = signal(false);

  const prepared = computed(() => {
    if (props.incomplete === true) {
      return undefined;
    }
    return resolveMermaidDiagram(
      props.code,
      props.renderers ?? defaultMermaidRenderers,
    );
  });

  return (
    <If
      when={prepared()}
      else={
        <View
          testID="mermaid-fallback"
          style={{
            alignSelf: "stretch",
            width: "100%",
            maxWidth: "100%",
            minWidth: 0,
            borderWidth: border.hair,
            borderColor: c().border,
            borderRadius: radius.lg,
            backgroundColor: c().surface,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              ...row,
              justifyContent: "space-between",
              gap: space[8],
              paddingHorizontal: space[12],
              paddingVertical: space[4],
              borderBottomWidth: border.hair,
              borderColor: c().border,
            }}
          >
            <View style={{ ...row, gap: space[8], minWidth: 0, flexShrink: 1 }}>
              <Label variant="caption" tone="muted" weight={weight.medium}>
                {uiText("mermaidSourceTitle")}
              </Label>
              <Label variant="caption" tone="faint" lines={1}>
                {props.incomplete === true
                  ? uiText("mermaidStreaming")
                  : uiText("mermaidFallbackHint")}
              </Label>
            </View>
            <CopyButton
              value={props.code}
              label={uiText("copyCode")}
              tone="ghost"
              labelTone="muted"
              size={control.sm}
            />
          </View>
          <MermaidSourceBody code={props.code} />
        </View>
      }
    >
      {(diagram) => (
        <View
          testID="mermaid-card"
          style={{
            alignSelf: "stretch",
            width: "100%",
            maxWidth: "100%",
            minWidth: 0,
            borderWidth: border.hair,
            borderColor: c().border,
            borderRadius: radius.lg,
            backgroundColor: c().canvas,
            overflow: "hidden",
          }}
        >
          <View
            style={{
              ...row,
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: space[8],
              paddingHorizontal: space[12],
              paddingVertical: space[4],
              backgroundColor: c().surface,
              borderBottomWidth: border.hair,
              borderColor: c().border,
            }}
          >
            <Label variant="caption" tone="muted" weight={weight.medium}>
              {diagramHeading(diagram().kind)}
            </Label>
            <View style={{ ...row, flexWrap: "wrap", gap: space[4] }}>
              <Segmented
                value={mode()}
                labelVariant="caption"
                options={[
                  { value: "diagram", label: uiText("mermaidViewDiagram") },
                  { value: "source", label: uiText("mermaidViewSource") },
                ]}
                onChange={(next) => {
                  mode.set(next);
                }}
              />
              <Button
                label={uiText("mermaidExpand")}
                tooltip={uiText("mermaidExpandLabel")}
                icon="external"
                tone="ghost"
                size={control.sm}
                iconSize={icon.sm}
                labelVariant="caption"
                labelTone="muted"
                onPress={() => {
                  expanded.set(true);
                }}
              />
              <CopyButton
                value={props.code}
                label={uiText("copyCode")}
                tone="ghost"
                labelTone="muted"
                size={control.sm}
              />
            </View>
          </View>

          <If
            when={mode() === "diagram"}
            else={<MermaidSourceBody code={props.code} />}
          >
            {/* Horizontal scroll only inline so long diagrams never trap vertical page scrolling. */}
            <Scroll
              horizontal
              style={{ width: "100%", maxWidth: "100%" }}
              contentStyle={{ minWidth: diagram().width }}
            >
              {diagram().render()}
            </Scroll>
          </If>

          <MermaidFullscreenDialog
            code={props.code}
            diagram={diagram()}
            open={expanded}
            onClose={() => {
              expanded.set(false);
            }}
          />
        </View>
      )}
    </If>
  );
}
