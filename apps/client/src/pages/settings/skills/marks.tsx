import { type SkillMark, markLabel } from "./library";
import { View, type JSX } from "nsh";

import { Badge, row, space } from "../../../ui";

/**
 * What in a skill asks to be looked at, as small badges say it: changed here, an update that
 * waits, a conflict, a copy; nothing when all is as it should be (docs/DESIGN.md §1: a state
 * that is fine says nothing).
 */
export function SkillMarks(props: {
  marks: readonly SkillMark[];
  /** Space above, where the marks follow a line of text. */
  top?: boolean;
}): JSX.Element {
  return (
    <If when={props.marks.length > 0}>
      <View
        style={{
          ...row,
          flexWrap: "wrap",
          gap: space[4],
          paddingTop: props.top === true ? space[4] : 0,
        }}
      >
        <Each of={[...props.marks]} key={(mark) => mark.key}>
          {(mark) => (
            <Badge
              label={markLabel(mark())}
              tone={mark().tone}
              size="caption"
            />
          )}
        </Each>
      </View>
    </If>
  );
}
