import type { RunBlock } from "@yuki/client-contracts";
import { shapeOf } from "@yuki/client-contracts/tool-shape";
import { type JSX, View } from "nsh";
import {
  colors,
  space,
  border,
  Caption,
  row,
  Label,
  weight,
} from "../../../ui";
import { uiText } from "../../../i18n";
import { TaskGlyph } from "../../tasks/status";

interface PlanStepItem {
  content: string;
  status: string;
}

export function latestPlanOf(
  steps: readonly RunBlock[],
): PlanStepItem[] | undefined {
  for (let index = steps.length - 1; index >= 0; index--) {
    const step = steps[index];
    if (step.type !== "tool") {
      continue;
    }
    const shape = shapeOf(step);
    if (shape.kind === "plan" && shape.items.length > 0) {
      return shape.items;
    }
  }
  return undefined;
}

function planGlyphStatus(
  status: string,
): "done" | "in_progress" | "cancelled" | "todo" {
  switch (status) {
    case "completed":
    case "done":
      return "done";
    case "in_progress":
    case "running":
      return "in_progress";
    case "cancelled":
    case "canceled":
      return "cancelled";
    default:
      return "todo";
  }
}

/** Plan checklist rendered outside the process fold so plans always stay visible. */
export function InlinePlan(props: { items: PlanStepItem[] }): JSX.Element {
  const c = colors();
  return (
    <View
      testID="reply-plan"
      style={{
        marginLeft: space[8],
        paddingLeft: space[12],
        paddingVertical: space[4],
        borderLeftWidth: border.thick,
        borderColor: c().border,
        gap: space[4],
      }}
    >
      <Caption text={uiText("processPlanTitle")} />
      <Each of={props.items} key="index">
        {(entry) => {
          const done = (): boolean =>
            entry().status === "completed" ||
            entry().status === "done" ||
            entry().status === "cancelled" ||
            entry().status === "canceled";
          const current = (): boolean =>
            entry().status === "in_progress" || entry().status === "running";
          return (
            <View style={{ ...row, gap: space[8] }}>
              <TaskGlyph status={planGlyphStatus(entry().status)} />
              <Label
                variant="small"
                weight={current() ? weight.medium : weight.regular}
                tone={done() ? "muted" : "ink"}
                style={{ flex: 1, minWidth: 0 }}
              >
                {entry().content}
              </Label>
            </View>
          );
        }}
      </Each>
    </View>
  );
}
