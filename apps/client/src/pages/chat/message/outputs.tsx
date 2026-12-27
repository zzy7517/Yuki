import type { MessagePart } from "./model";
import { type JSX, computed } from "nsh";
import { TimelineRowVisibility as useTimelineRowVisibility } from "../timeline-visibility";
import { widgetFrom, Widget } from "../widgets/widget";
import { openUiFrom, OpenUiView } from "../../../plugins";
import { uiText } from "../../../i18n";
import {
  type MessageArtifactRef,
  messageArtifactsOf,
  type RunBlock,
  isArtifactKind,
} from "@yuki/client-contracts";
import { isRecord } from "@yuki/json";
import { ArtifactCard } from "../artifact-card";
import { isArtifactDeleted } from "../../../services/artifacts";

export function MessageOutputs(part: MessagePart): JSX.Element {
  const model = part.model;
  const { props, item, host, content, active } = model;
  const visibility = useTimelineRowVisibility();
  // While it works, everything is in the window and nothing outside it.
  const widgets = computed(() =>
    (active() ? [] : content().steps).flatMap((step) => {
      const widget = widgetFrom(step);
      return widget ? [widget] : [];
    }),
  );
  // Native OpenUI Lang cards (`render_ui`) stream inline directly on the message.
  const openUiCards = computed(() =>
    content().steps.flatMap((step) => {
      const card = openUiFrom(step, uiText("defaultWidgetTitle"));
      return card ? [card] : [];
    }),
  );
  const nearViewport = computed(
    () => active() || visibility.isNearViewport(item().id),
  );
  const artifacts = (): MessageArtifactRef[] => messageArtifactsOf(item().data);
  const streamingArtifacts = (): MessageArtifactRef[] =>
    content()
      .steps.filter(
        (step): step is Extract<RunBlock, { type: "tool" }> =>
          step.type === "tool" &&
          step.name === "write_artifact" &&
          step.status === "running",
      )
      .map((step) => {
        const input = isRecord(step.input) ? step.input : {};
        return {
          artifactId:
            typeof input.artifact_id === "string" && input.artifact_id.trim()
              ? input.artifact_id
              : step.id,
          title:
            typeof input.title === "string" && input.title.trim()
              ? input.title
              : uiText("artifacts"),
          kind: isArtifactKind(input.kind) ? input.kind : "markdown",
          version:
            typeof input.expected_version === "number"
              ? input.expected_version + 1
              : 1,
          filename: typeof input.filename === "string" ? input.filename : "",
          size: typeof input.content === "string" ? input.content.length : 0,
          summary: typeof input.summary === "string" ? input.summary : "",
        };
      });

  return (
    <>
      <Each of={openUiCards()} key={(itemCard) => itemCard.id}>
        {(itemCard) => (
          <OpenUiView
            value={itemCard()}
            conversationId={item().conversationId}
            messageId={item().id}
            nearViewport={nearViewport}
            onDraft={props.onWidgetDraft}
            onOpenFile={props.onOpenFileInCenter ?? props.onOpenFile}
            onOpenArtifact={props.onOpenArtifact}
          />
        )}
      </Each>
      <Each of={widgets()} key={(widget) => widget.id}>
        {(widget) => (
          <Widget
            value={widget()}
            conversationId={item().conversationId}
            messageId={item().id}
            onDraft={props.onWidgetDraft}
            onOpenArtifact={props.onOpenArtifact}
          />
        )}
      </Each>
      <Each
        of={streamingArtifacts()}
        key={(entry) => `stream:${entry.artifactId}:${entry.version}`}
      >
        {(entry) => <ArtifactCard artifact={entry()} streaming />}
      </Each>
      <Each
        of={artifacts()}
        key={(entry) => `${entry.artifactId}:${entry.version}`}
      >
        {(entry) => (
          <ArtifactCard
            artifact={entry()}
            deleted={isArtifactDeleted(host, entry().artifactId)}
            onOpen={props.onOpenArtifact}
          />
        )}
      </Each>
    </>
  );
}
