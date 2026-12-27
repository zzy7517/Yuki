import { type JSX, View } from "nsh";
import { Label } from "./text";
import { border, radius, space, weight } from "./tokens";
import { colors } from "./theme";

/**
 * A four-digit code a person reads off the screen and types back to prove it is them (computer
 * use): in a box of its own, monospaced and spaced as a pairing code is, so it is told apart
 * from what surrounds it and read digit by digit.
 */
export function ProofCode(props: { code: string }): JSX.Element {
  const c = colors();
  return (
    <View
      style={{
        alignSelf: "flex-start",
        flexShrink: 0,
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.md,
        backgroundColor: c().surface,
        paddingHorizontal: space[12],
        paddingVertical: space[8],
      }}
    >
      <Label variant="subtitle" mono tracking="code" weight={weight.strong}>
        {props.code}
      </Label>
    </View>
  );
}
