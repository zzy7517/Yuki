import type { SkillMark } from "./library";
import { View } from "nsh";
import { row } from "../../../components/theme";
import { space } from "../../../components/tokens";
import { Badge } from "../../../ui";
import { markLabel } from "./library";

/**
 * What in a skill asks to be looked at, as small badges say it: changed here, an update that
 * waits, a conflict, a copy; nothing when all is as it should be (docs/DESIGN.md §1: a state
 * that is fine says nothing).
 */
export function SkillMarks(props: {
  marks: readonly SkillMark[];
  /** Space above, where the marks follow a line of text. */
  top?: boolean;
}) {
  return (
    <If when={props.marks.length > 0}>
      <View
        style={{
          ...row,
          flexWrap: "wrap",
          gap: space[4],
          paddingTop: props.top ? space[4] : 0,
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
