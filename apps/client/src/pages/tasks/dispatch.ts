import type { TaskDispatch, TaskTierCandidate } from "@yuki/client-contracts";
import { shownRuntimeModel } from "../../components/runtime-mark";
import { uiText } from "../../i18n";
import { runtimeName } from "../../services/machine-refusal";

export function candidateLabel(choice: TaskTierCandidate): string {
  return [
    runtimeName(choice.runtime),
    shownRuntimeModel(choice.model) ?? uiText("runtimeDefault"),
    choice.thinkingLevel ?? uiText("modelDefault"),
  ].join(" · ");
}

export function dispatchLabel(dispatch: TaskDispatch): string {
  return uiText("dispatchSelection", {
    tier: dispatch.tier,
    choice: candidateLabel(dispatch),
  });
}
