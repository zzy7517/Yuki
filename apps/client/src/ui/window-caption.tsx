import type { WindowRef } from "nsh/desktop";
import type { ViewStyle } from "nsh";
import { Image, View, windowSize } from "nsh";
import logo from "../../assets/Yuki-Logo.png";
import { colors, row } from "../components/theme";
import type { light } from "../components/theme";
import {
  border,
  control,
  icon,
  sizes,
  space,
  weight,
} from "../components/tokens";
import { Label } from "./text";
import {
  chromeBackdrop,
  desktopTranslucent,
  WindowControls,
} from "./desktop-frame";

export function captionStyle(c: typeof light, focused = true): ViewStyle {
  return {
    backgroundColor: focused ? c.surface : c.canvas,
    borderBottomWidth: border.hair,
    borderBottomColor: c.border,
  };
}

/** Windows and Linux use an app-drawn caption for the frameless desktop window. */
export function WindowCaption(props: {
  title: string;
  win: WindowRef;
  /** The expanded sidebar already shows the portrait and name. */
  wordmark?: boolean;
}) {
  const c = colors();
  return (
    <View
      testID="window-caption"
      desktop={{ windowDrag: true }}
      {...chromeBackdrop()}
      style={{
        ...row,
        ...captionStyle(c(), props.win.state()?.focused ?? true),
        ...(desktopTranslucent() ? { backgroundColor: c().chrome } : {}),
        flexShrink: 0,
        height: control.lg,
        paddingLeft: space[8],
        paddingRight: space[4],
        gap: space[4],
      }}
    >
      <If when={props.wordmark !== false}>
        <Image
          src={logo}
          fadeDuration={0}
          accessibilityElementsHidden
          style={{ width: icon.md, height: icon.md }}
        />
        <Label
          variant="small"
          lines={1}
          weight={weight.strong}
          style={{
            marginRight:
              windowSize().width >= sizes.wideListAt ? space[16] : space[4],
          }}
        >
          {props.title}
        </Label>
      </If>
      <View style={{ flex: 1 }} />
      <WindowControls win={props.win} />
    </View>
  );
}
