import { View } from "nsh";
import { colors } from "../components/theme";
import { Label } from "./text";
import { space, weight } from "../components/tokens";
import { corner, Skin } from "../components/window-style";

/** A dark multi-line tooltip box shared by usage hover targets across Settings and Tasks. */
export function HintBox(props: { lines: string[] }) {
  const c = colors();
  const skin = Skin();
  return (
    <View
      style={{
        paddingHorizontal: space[12],
        paddingVertical: space[8],
        gap: space[2],
        borderRadius: corner(skin(), "sm"),
        backgroundColor: c().ink,
      }}
    >
      <Each of={props.lines}>
        {(line) => (
          <Label variant="small" tone="canvas" weight={weight.regular}>
            {line()}
          </Label>
        )}
      </Each>
    </View>
  );
}
