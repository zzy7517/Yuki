import {
  COMPUTER_USE_DECISIONS,
  type ComputerUseAsk,
  type ComputerUseDecision,
  type ComputerUseStatus,
  type InteractionView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-contracts/wire";
import type { Layout } from "../components";
import { platform } from "nsh";
import { uiText } from "../i18n";

/**
 * What the settings page and the approval card share about computer use: the host's engine for
 * letting an agent operate the apps of the Mac it runs on. Whether there is one is the host's
 * to say (`computerUse.*` in `hello.ops`, `features.computerUse`), never this device's. A
 * question that is an approval carries `computerUse` (`ComputerUseAsk`): the host asking a
 * person to let the agent operate an app.
 */

/**
 * Whether this surface may loosen the rules: turning the switch on, switching to "Don't ask",
 * resuming, allowing an app. Those ask a person to type a code shown on screen, so they stay on
 * the native app off a phone. The web build is a page in a browser, which may be on the Mac the
 * helper can capture, and a phone only looks and pauses in this first phase. Tightening
 * (turning off, asking again, pausing, refusing, revoking an app) is anyone's, anywhere.
 */
export function canLoosenComputerUse(layout: Layout): boolean {
  return platform.os !== "web" && layout !== "phone";
}

/**
 * The three answers a question offers, where its `options` are the contract's
 * (`COMPUTER_USE_DECISIONS`): exactly those codes, each in its place. A card words the answers
 * itself and sends the code back, so which is which depends on no one's wording or order. A
 * question that lists anything else offers nothing to tell them apart, and is not one to answer
 * here.
 */
export function computerUseDecisions(
  item: Pick<InteractionView, "options">,
): readonly ComputerUseDecision[] | undefined {
  const same =
    item.options.length === COMPUTER_USE_DECISIONS.length &&
    item.options.every((option, at) => option === COMPUTER_USE_DECISIONS[at]);
  return same ? COMPUTER_USE_DECISIONS : undefined;
}

/**
 * Why a loosening was refused, where the host refused it for the code
 * (`COMPUTER_USE_PROOF_PROBLEMS`: none sent, or one that is not the code on screen): said in
 * the client's own words. Undefined for any other refusal, whose own sentence is shown as it is.
 */
export function computerUseRefusalText(problem: unknown): string | undefined {
  const code = problem instanceof WireError ? problem.problem?.code : undefined;
  if (code === "proof_required") {
    return uiText("computerUseProofRequired");
  }
  if (code === "proof_wrong") {
    return uiText("computerUseProofWrong");
  }
  return undefined;
}

/**
 * How the switch stands, as the settings directory reads it: off, paused, or on and open for
 * an agent. Something in the way (`problem`) is said on the page, not here.
 */
export function computerUseStanding(
  status: ComputerUseStatus | undefined,
): "off" | "paused" | "on" {
  if (status?.enabled !== true) {
    return "off";
  }
  return status.paused ? "paused" : "on";
}

/** What the agent wanted to do first, in a person's words; the tool's own name when it is none
 * of the ones known here. */
export function computerUseActionWord(tool: string): string {
  switch (tool) {
    case "computer_click":
      return uiText("computerUseActionClick");
    case "computer_type":
      return uiText("computerUseActionType");
    case "computer_key":
      return uiText("computerUseActionKey");
    case "computer_scroll":
      return uiText("computerUseActionScroll");
    case "computer_set":
      return uiText("computerUseActionSet");
    case "computer_launch":
      return uiText("computerUseActionLaunch");
    default:
      return tool;
  }
}

/**
 * The words of a question's approval for a list or a strip that names it: who asks for what.
 * Without the agent's name, the app alone.
 */
export function computerUseAskTitle(
  ask: ComputerUseAsk,
  agentName?: string,
): string {
  return agentName === undefined
    ? uiText("computerUseAskTitleBare", { app: ask.appName })
    : uiText("computerUseAskTitle", { agent: agentName, app: ask.appName });
}
