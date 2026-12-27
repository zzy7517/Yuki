import type {
  AgentView,
  TaskDispatch,
  TaskDispatchTier,
  TaskTierCandidate,
} from "@yuki/client-contracts";
import { shownRuntimeModel } from "../../components/runtime-mark";
import { uiText } from "../../i18n";
import { runtimeName } from "../../services/machine-refusal";

export function candidateLabel(
  choice: TaskTierCandidate,
  agent?:
    | Pick<AgentView, "name" | "runtime" | "model" | "thinkingLevel">
    | undefined,
): string {
  if ("agentId" in choice) {
    if (!agent) {
      return uiText("dispatchDeletedAgent");
    }
    return [
      agent.name,
      runtimeName(agent.runtime),
      shownRuntimeModel(agent.model) ?? uiText("runtimeDefault"),
      agent.thinkingLevel ?? uiText("modelDefault"),
    ].join(" · ");
  }
  return [
    runtimeName(choice.runtime),
    shownRuntimeModel(choice.model) ?? uiText("runtimeDefault"),
    choice.thinkingLevel ?? uiText("modelDefault"),
  ].join(" · ");
}

export function dispatchLabel(dispatch: TaskDispatch): string {
  const runtimePart = candidateLabel({
    runtime: dispatch.runtime,
    model: dispatch.model,
    thinkingLevel: dispatch.thinkingLevel,
  });
  const choice =
    dispatch.agentName !== undefined && dispatch.agentName !== ""
      ? `${dispatch.agentName} · ${runtimePart}`
      : runtimePart;
  return uiText("dispatchSelection", {
    tier: dispatch.tier,
    choice,
  });
}

const names = {
  simple: "dispatchSimple",
  normal: "dispatchNormal",
  complex: "dispatchComplex",
  ultra: "dispatchUltra",
} as const;

export function tierName(tier: TaskDispatchTier): string {
  return uiText(names[tier]);
}
