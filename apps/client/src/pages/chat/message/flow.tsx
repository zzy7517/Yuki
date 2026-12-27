import {
  type RunFlowPiece,
  type ProcessSegment,
  processFoldKeys,
} from "../process-segments";
import type { TaskRoleContext } from "../task-role";
import { type JSX, computed, View } from "nsh";
import type { MessageView } from "@yuki/client-contracts";
import type { chatText } from "../../../components/editor";
import type { MessagePlugins } from "./content";
import { space } from "../../../ui";
import { SteeredInsert } from "./steer";
import { ProgressReport } from "./progress";
import { Markdown } from "../../../components";

function pieceKey(piece: RunFlowPiece): string {
  if (piece.type === "segment") {
    return `seg-${piece.segment.id}`;
  }
  return piece.type === "progress"
    ? `progress-${piece.message.id}`
    : `insert-${piece.message.id}`;
}

export type FlowSpeaker = "none" | "executor" | "user" | "agent-insert";

export function speakerOfPiece(piece: RunFlowPiece | undefined): FlowSpeaker {
  if (!piece) {
    return "none";
  }
  if (piece.type === "segment" || piece.type === "progress") {
    return "executor";
  }
  return piece.message.author === "user" ? "user" : "agent-insert";
}

export function needsExecutorHeader(
  previous: FlowSpeaker,
  isTask: boolean,
): boolean {
  if (previous === "none" || previous === "agent-insert") {
    return true;
  }
  return previous === "user" && isTask;
}

/**
 * One reply's processes, with each steered insert and mid-run progress report in true event order.
 * Stop stays on the latest process: an insert or progress report is not one.
 */
export function ProcessFlow(props: {
  pieces: RunFlowPiece[];
  phone: boolean;
  taskContext?: TaskRoleContext;
  initialSpeaker: () => FlowSpeaker;
  initialStamp: () => string;
  renderResumedHeader: (stamp?: string) => JSX.Element;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
  segment: (segment: () => ProcessSegment, keys: () => number[]) => JSX.Element;
}): JSX.Element {
  const positions = computed(() => processFoldKeys(props.pieces));
  const isTask = (): boolean => props.taskContext?.isTask === true;
  return (
    <View style={{ gap: space[8], alignSelf: "stretch" }}>
      <Each of={props.pieces} key={pieceKey}>
        {(piece, index) => {
          // Which kind a key has does not change. The steps/messages do: read them through the
          // piece signal, or the process keeps the list it mounted with.
          const segment = (): ProcessSegment => {
            const item = piece();
            return item.type === "segment"
              ? item.segment
              : { id: "start", steps: [] };
          };
          if (piece().type === "insert") {
            const current = (): MessageView | undefined => {
              const item = piece();
              return item.type === "insert" ? item.message : undefined;
            };
            return (
              <If when={current()} else={<View />}>
                {(message) => (
                  <View style={{ marginVertical: space[12] }}>
                    <SteeredInsert
                      message={message}
                      phone={props.phone}
                      taskContext={props.taskContext}
                      textOf={props.textOf}
                      pluginsFor={props.pluginsFor}
                    />
                  </View>
                )}
              </If>
            );
          }
          if (piece().type === "progress") {
            const current = (): MessageView | undefined => {
              const item = piece();
              return item.type === "progress" ? item.message : undefined;
            };
            return (
              <If when={current()} else={<View />}>
                {(message) => (
                  <ProgressReport
                    message={message}
                    phone={props.phone}
                    taskContext={props.taskContext}
                    textOf={props.textOf}
                    pluginsFor={props.pluginsFor}
                  />
                )}
              </If>
            );
          }
          const prevSpeaker = (): FlowSpeaker => {
            const i = index();
            if (i <= 0) {
              return props.initialSpeaker();
            }
            return speakerOfPiece(props.pieces[i - 1]);
          };
          const showHeader = (): boolean =>
            needsExecutorHeader(prevSpeaker(), isTask());
          const headerStamp = (): string | undefined =>
            prevSpeaker() === "none" ? props.initialStamp() : undefined;
          const keys = (): number[] => positions()[index()] ?? [];
          return (
            <View style={{ gap: space[8], alignSelf: "stretch" }}>
              <If when={showHeader()}>
                {props.renderResumedHeader(headerStamp())}
              </If>
              <If when={segment().note} else={props.segment(segment, keys)}>
                {(text) => (
                  <Markdown value={text()} variant="reading" compactHeadings />
                )}
              </If>
            </View>
          );
        }}
      </Each>
    </View>
  );
}
