import type {
  TaskDispatch,
  TaskDispatchTier,
  TaskTierCandidate,
} from "@yuki/client-contracts";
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

const names = {
  simple: "dispatchSimple",
  normal: "dispatchNormal",
  complex: "dispatchComplex",
  ultra: "dispatchUltra",
} as const;

export function tierName(tier: TaskDispatchTier): string {
  return uiText(names[tier]);
}
