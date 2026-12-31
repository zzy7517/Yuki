import { View, type JSX } from "nsh";
import { colors } from "./theme";
import { Label } from "./text";
import { radius, space, weight } from "./tokens";

/** A dark multi-line tooltip box shared by usage hover targets across Settings and Tasks. */
export function HintBox(props: { lines: string[] }): JSX.Element {
  const c = colors();
  return (
    <View
      style={{
        paddingHorizontal: space[12],
        paddingVertical: space[8],
        gap: space[2],
        borderRadius: radius.md,
        backgroundColor: c().ink,
      }}
    >
      <Each of={props.lines}>
        {(line) => (
          <Label variant="caption" tone="canvas" weight={weight.regular}>
            {line()}
          </Label>
        )}
      </Each>
    </View>
  );
}
