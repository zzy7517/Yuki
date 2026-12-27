import type { createTaskProcess } from "../task-process";
import type { RunFlowPiece } from "../process-segments";
import type { TaskRoleContext } from "../task-role";
import { type FlowSpeaker, ProcessFlow } from "./flow";
import type { JSX } from "nsh";
import type { MessageView } from "@yuki/client-contracts";
import type { chatText } from "../../../components/editor";
import type { MessagePlugins } from "./content";
import { TurnSegment } from "./turn-segment";

/**
 * What a finished reply did on its way, one gray line per thinking process: an insert or progress
 * report starts another, and the words that did sit between the two. Each call is its verb and its
 * object ("Read config.json · Ran pnpm test"), folded. Opened, it is that process's steps, and the
 * way to the whole run.
 */
export function TurnSteps(props: {
  detail: ReturnType<typeof createTaskProcess>;
  pieces: RunFlowPiece[];
  phone: boolean;
  taskContext?: TaskRoleContext;
  initialSpeaker: () => FlowSpeaker;
  renderResumedHeader: (stamp?: string) => JSX.Element;
  initialStamp: () => string;
  isSegmentOpen: (keys: number[]) => boolean;
  onSegmentOpenChange: (keys: number[], open: boolean) => void;
  onViewMore?: (() => void) | undefined;
  textOf: (message: MessageView) => Parameters<typeof chatText.View>[0]["text"];
  pluginsFor: MessagePlugins;
}): JSX.Element {
  return (
    <ProcessFlow
      pieces={props.pieces}
      phone={props.phone}
      taskContext={props.taskContext}
      initialSpeaker={props.initialSpeaker}
      renderResumedHeader={props.renderResumedHeader}
      initialStamp={props.initialStamp}
      textOf={props.textOf}
      pluginsFor={props.pluginsFor}
      segment={(segment, keys) => (
        <TurnSegment
          detail={props.detail}
          steps={() => segment().steps}
          open={() => props.isSegmentOpen(keys())}
          onOpenChange={(open) => {
            props.onSegmentOpenChange(keys(), open);
          }}
          onViewMore={props.onViewMore}
        />
      )}
    />
  );
}
