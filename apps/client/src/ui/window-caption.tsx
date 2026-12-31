import { TitleBar } from "shadcn-nsh/title-bar";
import type { WindowRef } from "nsh/desktop";
import { type ViewStyle, Image, View, windowSize, type JSX } from "nsh";

import logo from "../../assets/Yuki-Logo.png";
import { colors, row, type light } from "./theme";

import { border, control, icon, sizes, space, weight } from "./tokens";
import { Label } from "./text";
import { desktopTranslucent, WindowControls } from "./desktop-frame";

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
}): JSX.Element {
  const c = colors();
  return (
    <TitleBar
      testID="window-caption"
      style={{
        ...captionStyle(c(), props.win.state()?.focused ?? true),
        ...(desktopTranslucent() ? { backgroundColor: "transparent" } : {}),
        flexShrink: 0,
        height: control.lg,
        minHeight: control.lg,
      }}
      contentStyle={{
        ...row,
        paddingHorizontal: 0,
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
    </TitleBar>
  );
}
