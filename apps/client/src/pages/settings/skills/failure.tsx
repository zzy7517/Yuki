import type { JSX } from "nsh";
import { View } from "nsh";
import { Label } from "../../../components";
import { space } from "../../../components/tokens";
import { problemText } from "../../../services/problem-text";
import {
  skillRefusalDetail,
  skillRefusalText,
} from "../../../services/skill-refusal";

/** Why something asked of the skill library was refused or failed: the sentence, and what the host wrote under it. */
export interface SkillFailure {
  text: string;
  /** What the host or the system said (git's words, an errno): shown as it came, under the sentence. */
  detail?: string;
}

/**
 * A failure of the skill library in the user's words. The library's own refusals are said by
 * their code (`services/skill-refusal.ts`), with what the host wrote under it; anything else
 * is said as every failure is (`problemText`): the host's own sentence when it reads as one.
 */
export function skillFailure(problem: unknown): SkillFailure {
  const text = skillRefusalText(problem);
  const detail = skillRefusalDetail(problem);
  if (text === undefined) return { text: problemText(problem) };
  return detail === undefined ? { text } : { text, detail };
}

/** A failure where what was asked for stood: its sentence in red, the host's own words under it. */
export function Failure(props: { failure: SkillFailure }): JSX.Element {
  return (
    <View
      role="alert"
      accessibilityLiveRegion="assertive"
      style={{ gap: space[4] }}
    >
      <Label variant="small" tone="red">
        {props.failure.text}
      </Label>
      <If when={props.failure.detail}>
        {(detail) => (
          <Label variant="small" tone="muted" mono>
            {detail()}
          </Label>
        )}
      </If>
    </View>
  );
}
