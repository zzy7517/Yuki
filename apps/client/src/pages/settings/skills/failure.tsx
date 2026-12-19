import type { JSX } from "nsh";
import { View } from "nsh";
import { space } from "../../../components/tokens";
import { Callout } from "../../../ui";
import { hostSentence, problemText } from "../../../services/problem-text";
import {
  skillRefusal,
  skillRefusalText,
} from "../../../services/skill-refusal";

/** Why something asked of the skill library was refused or failed: the sentence, and what the host wrote under it. */
export interface SkillFailure {
  text: string;
  /** What the host or the system said (git's words): shown as it came, under the sentence. */
  detail?: string;
}

/**
 * The refusals whose reason is in what the host wrote under its code: why an address is not
 * one, what git said. The others are said in full by theirs.
 */
const reasonsOfHost = new Set(["gitAddress", "gitFailed"]);

/**
 * A failure of the skill library in the user's words. The library's own refusals are said by
 * their code (`services/skill-refusal.ts`), with what the host wrote under it where that is
 * the reason; anything else is said as every failure is (`problemText`): the host's own
 * sentence when it reads as one.
 */
export function skillFailure(problem: unknown): SkillFailure {
  const text = skillRefusalText(problem);
  if (text === undefined) {
    return { text: problemText(problem) };
  }
  const refusal = skillRefusal(problem);
  const detail =
    refusal !== undefined && reasonsOfHost.has(refusal.code)
      ? hostSentence(problem)
      : undefined;
  return detail === undefined ? { text } : { text, detail };
}

/** A failure where what was asked for stood, as an error is drawn everywhere (`Callout`). */
export function Failure(props: { failure: SkillFailure }): JSX.Element {
  return (
    <View style={{ paddingVertical: space[4] }}>
      <Callout
        tone="danger"
        title={props.failure.text}
        description={props.failure.detail}
      />
    </View>
  );
}
