import type { MermaidRenderer } from "./renderer";
import type { SequenceLayout } from "./sequence-layout";
import { Image, View } from "nsh";
import { Selectable } from "../../ui/selectable";
import { Label } from "../../ui/text";
import { colors } from "../theme";
import { border, radius, space, weight } from "../tokens";
import {
  buildSequenceVectorSvg,
  layoutSequenceDiagram,
} from "./sequence-layout";
import { parseMermaid } from "./sequence-parser";

/**
 * Pure-vector SVG overlay + native `nsh` `<Label>` rendering of a laid-out
 * Mermaid sequence diagram. Using native labels guarantees crisp CJK glyphs,
 * theme contrast, and full accessibility across web, desktop, and mobile.
 */
function SequenceDiagramStage(props: { layout: SequenceLayout }) {
  const c = colors();
  const svgSrc = () => {
    const theme = c();
    const svg = buildSequenceVectorSvg(props.layout, {
      lifeline: theme.strong,
      arrow: theme.ink,
      blockBorder: theme.strong,
      blockDivider: theme.strong,
      actor: theme.ink,
    });
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  };

  return (
    <View
      testID="mermaid-diagram-stage"
      style={{
        position: "relative",
        width: props.layout.width,
        height: props.layout.height,
        backgroundColor: c().canvas,
      }}
    >
      {/* 1. Control-flow frames (alt / else / opt / loop / par / critical / break). */}
      <Each of={props.layout.blocks} key={(block) => block.key}>
        {(block) => (
          <View
            testID="mermaid-block-frame"
            style={{
              position: "absolute",
              left: block().x,
              top: block().y,
              width: block().width,
              height: block().height,
              borderWidth: border.hair,
              borderColor: c().strong,
              borderRadius: radius.md,
              backgroundColor:
                block().depth % 2 === 0 ? c().overlay : c().surface,
            }}
          >
            <View
              style={{
                position: "absolute",
                left: 0,
                top: 0,
                minWidth: block().badgeWidth,
                height: block().badgeHeight,
                paddingHorizontal: space[8],
                backgroundColor: c().selected,
                borderRightWidth: border.hair,
                borderBottomWidth: border.hair,
                borderColor: c().strong,
                borderTopLeftRadius: radius.md,
                borderBottomRightRadius: radius.sm,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Label variant="caption" weight={weight.strong} tone="ink">
                {block().operator}
              </Label>
            </View>
          </View>
        )}
      </Each>

      {/* 2. Pure vector layer: lifelines, actor icons, arrows, arrowheads, dashed dividers. */}
      <Image
        src={svgSrc()}
        fadeDuration={0}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: props.layout.width,
          height: props.layout.height,
        }}
      />

      {/* 3. Optional diagram title. */}
      <If when={props.layout.title && props.layout.titleY !== undefined}>
        <View
          style={{
            position: "absolute",
            left: 0,
            top: props.layout.titleY ?? 0,
            width: props.layout.width,
            alignItems: "center",
          }}
        >
          <Label variant="small" weight={weight.strong} tone="ink">
            {props.layout.title ?? ""}
          </Label>
        </View>
      </If>

      {/* 4. Block section condition labels. */}
      <Each of={props.layout.blocks} key={(block) => `lbl-${block.key}`}>
        {(block) => (
          <Each of={block().sections} key={(section) => section.key}>
            {(section) => (
              <If when={section().lines.length > 0}>
                <View
                  style={{
                    position: "absolute",
                    left: section().labelX,
                    top: section().labelY,
                    width: section().labelWidth,
                  }}
                >
                  <Label
                    variant="caption"
                    weight={weight.medium}
                    tone="mutedInk"
                  >
                    {section().lines.join("\n")}
                  </Label>
                </View>
              </If>
            )}
          </Each>
        )}
      </Each>

      {/* 5. Top and bottom participant boxes. */}
      <Each of={props.layout.participants} key={(p) => p.id}>
        {(participant) => (
          <>
            <Selectable
              testID="mermaid-participant"
              style={{
                position: "absolute",
                left: participant().boxX,
                top: participant().topBoxY,
                width: participant().boxWidth,
                height: participant().boxHeight,
                paddingHorizontal: space[8],
                paddingVertical: space[4],
                borderWidth: border.hair,
                borderColor: c().strong,
                borderRadius: radius.md,
                backgroundColor: c().surface,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Label
                variant="small"
                weight={weight.medium}
                tone="ink"
                style={{ textAlign: "center" }}
              >
                {participant().lines.join("\n")}
              </Label>
            </Selectable>
            <Selectable
              style={{
                position: "absolute",
                left: participant().boxX,
                top: participant().bottomBoxY,
                width: participant().boxWidth,
                height: participant().boxHeight,
                paddingHorizontal: space[8],
                paddingVertical: space[4],
                borderWidth: border.hair,
                borderColor: c().strong,
                borderRadius: radius.md,
                backgroundColor: c().surface,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Label
                variant="small"
                weight={weight.medium}
                tone="ink"
                style={{ textAlign: "center" }}
              >
                {participant().lines.join("\n")}
              </Label>
            </Selectable>
          </>
        )}
      </Each>

      {/* 6. Notes. */}
      <Each of={props.layout.notes} key={(note) => note.key}>
        {(note) => (
          <Selectable
            testID="mermaid-note"
            style={{
              position: "absolute",
              left: note().x,
              top: note().y,
              width: note().width,
              height: note().height,
              paddingHorizontal: space[8],
              paddingVertical: space[4],
              borderWidth: border.hair,
              borderColor: c().strong,
              borderRadius: radius.sm,
              backgroundColor: c().selected,
              justifyContent: "center",
            }}
          >
            <Label variant="caption" tone="ink">
              {note().lines.join("\n")}
            </Label>
          </Selectable>
        )}
      </Each>

      {/* 7. Message labels (canvas-backed so vertical lifelines stay behind text). */}
      <Each of={props.layout.messages} key={(msg) => msg.key}>
        {(msg) => (
          <If when={msg().lines.length > 0 && msg().lines.some(Boolean)}>
            <Selectable
              testID="mermaid-message-label"
              style={{
                position: "absolute",
                left: msg().labelX,
                top: msg().labelY,
                width: msg().labelWidth,
                paddingHorizontal: space[4],
                borderRadius: radius.sm,
                backgroundColor: c().canvas,
                alignItems: msg().align === "center" ? "center" : "flex-start",
              }}
            >
              <Label
                variant="caption"
                tone="ink"
                style={{
                  textAlign: msg().align === "center" ? "center" : "left",
                }}
              >
                {msg().lines.join("\n")}
              </Label>
            </Selectable>
          </If>
        )}
      </Each>
    </View>
  );
}

/** Built-in zero-dependency renderer for Mermaid `sequenceDiagram` blocks. */
export const sequenceDiagramRenderer: MermaidRenderer = {
  name: "sequence",
  prepare(code) {
    const result = parseMermaid(code);
    if (!result.ok) return undefined;
    const layout = layoutSequenceDiagram(result.diagram);
    return {
      kind: "sequence",
      width: layout.width,
      height: layout.height,
      render: () => <SequenceDiagramStage layout={layout} />,
    };
  },
};
