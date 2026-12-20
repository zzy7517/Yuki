import type { JSX } from "nsh";
import { View } from "nsh";
import { colors, Icon, row } from "../../components";
import { border, control, space } from "../../components/tokens";

/**
 * One line of warning above a chat: what stops it or is wrong with it, and the control that
 * supplies the way out (`role="alert"`, so it is said at once).
 */
export function Notice(props: {
  phone: boolean;
  testID: string;
  children?: JSX.Element;
}) {
  const c = colors();
  return (
    <View
      testID={props.testID}
      role="alert"
      style={{
        ...(props.phone
          ? { flexDirection: "column", alignItems: "stretch" }
          : { ...row, alignItems: "center" }),
        paddingVertical: space[8],
        paddingHorizontal: space[16],
        gap: space[8],
        flexShrink: 0,
        backgroundColor: c().warningFill,
        borderBottomWidth: border.hair,
        borderColor: c().warning,
      }}
    >
      <If when={!props.phone}>
        <Icon name="warning" tone="warningInk" size={control.sm} />
      </If>
      {props.children}
    </View>
  );
}
