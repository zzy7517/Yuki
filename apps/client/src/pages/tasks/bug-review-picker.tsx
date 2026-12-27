import type { AgentView, TaskBugReviewSpec } from "@yuki/client-contracts";
import { View, signal, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { ToggleSwitch, row, space } from "../../ui";
import { ReviewerMenu } from "./reviewer-menu";

function reviewerSpec(agent: AgentView): TaskBugReviewSpec {
  return agent.runtimeOnly === true
    ? {
        enabled: true,
        runtime: agent.runtime,
        ...(agent.model !== null && agent.model !== ""
          ? { model: agent.model }
          : {}),
        ...(agent.thinkingLevel ? { thinkingLevel: agent.thinkingLevel } : {}),
      }
    : { enabled: true, assignee: agent.id };
}

export function BugReviewPicker(props: {
  value: TaskBugReviewSpec | undefined;
  onChange: (spec: TaskBugReviewSpec | undefined) => void;
  machineId: string | undefined;
  disabled: boolean;
  phone: boolean;
}): JSX.Element {
  const host = useHost();
  const selected = signal("");
  const current = (): string => props.value?.assignee ?? selected();
  return (
    <View
      style={{
        ...row,
        flexWrap: "wrap",
        gap: space[8],
        alignItems: "center",
        minWidth: 0,
      }}
    >
      <ToggleSwitch
        label={uiText("bugReview")}
        checked={Boolean(props.value)}
        disabled={props.disabled}
        onChange={(enabled) => {
          selected.set("");
          props.onChange(enabled ? { enabled: true } : undefined);
        }}
      />
      <If when={props.value}>
        <ReviewerMenu
          agentId={current()}
          tier={props.value?.tier}
          runtimeLabel={
            props.value?.runtime !== undefined
              ? [
                  props.value.runtime,
                  props.value.model,
                  props.value.thinkingLevel,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : undefined
          }
          disabled={
            props.disabled ||
            props.machineId === undefined ||
            props.machineId === ""
          }
          machineId={props.machineId}
          phone={props.phone}
          onChange={(choice) => {
            const id = choice && "agentId" in choice ? choice.agentId : "";
            const agent = host.agent(id);
            if (id && !agent) {
              return;
            }
            selected.set(id);
            props.onChange({
              ...(agent
                ? reviewerSpec(agent)
                : choice && "tier" in choice
                  ? { enabled: true, tier: choice.tier }
                  : { enabled: true }),
              ...(props.value?.maxRounds !== undefined &&
              Boolean(props.value?.maxRounds)
                ? { maxRounds: props.value.maxRounds }
                : {}),
            });
          }}
        />
      </If>
    </View>
  );
}
