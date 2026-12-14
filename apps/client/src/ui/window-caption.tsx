import type { JSX } from "nsh";
import { Image, View, windowSize } from "nsh";
import type { WindowRef } from "nsh/desktop";
import logo from "../../assets/Yuki-Logo.png";
import { colors, Palette, row } from "../components/theme";
import {
  captionButton,
  captionControls,
  captionHeight,
  captionStyle,
  classic,
  Skin,
  titleInk,
} from "../components/window-style";
import { control, icon, sizes, space, weight } from "../components/tokens";
import { useText } from "../i18n";
import { Button } from "./button";
import { Icon, Label } from "./text";
import { WindowControls } from "./desktop-frame";

/** The workspace owns the desktop frame. Dialog captions only close their dialog. */
export function WindowCaption(props: {
  title: string;
  children?: JSX.Element;
  workspace?: boolean;
  win?: WindowRef;
  collapsed?: boolean;
  onToggleSidebar?: () => void;
  createLabel?: string;
  onCreate?: () => void;
  onClose?: () => void;
  onSearch?: () => void;
  onAppearance?: () => void;
}) {
  const skin = Skin();
  const c = colors();
  const text = useText();
  // The classic captions paint their own grounds, so their title and actions read in white on
  // them; every other skin's caption is a quiet bar of the palette itself, read in its own ink.
  const classicBar = () => classic(skin());
  const caption = () => (classicBar() ? { ...c(), ink: titleInk } : { ...c() });
  const controls = () =>
    props.workspace
      ? classicBar()
        ? { ...c(), buttonInk: titleInk, ring: titleInk, selected: c().brand }
        : { ...c() }
      : captionControls(skin(), c(), !!props.onClose);
  const sidebar = () =>
    text(props.collapsed ? "expandSidebar" : "collapseSidebar");
  return (
    <View
      testID="window-caption"
      desktop={{ windowDrag: !!props.win }}
      style={{
        ...row,
        ...captionStyle(skin(), c(), props.win?.state()?.focused ?? true),
        flexShrink: 0,
        height: captionHeight(skin()),
        paddingLeft: space[8],
        paddingRight: space[4],
        gap: space[4],
      }}
    >
      <Palette.Provider value={caption}>
        <If
          when={props.workspace}
          else={<Icon name="appWindow" size={icon.md} />}
        >
          <Image
            src={logo}
            fadeDuration={0}
            accessibilityElementsHidden
            style={{ width: icon.md, height: icon.md }}
          />
        </If>
        <Label
          variant="small"
          lines={1}
          weight={weight.strong}
          style={
            props.workspace
              ? {
                  marginRight:
                    windowSize().width >= sizes.wideListAt
                      ? space[16]
                      : space[4],
                }
              : { flex: 1 }
          }
        >
          {props.title}
        </Label>
      </Palette.Provider>
      <Palette.Provider value={controls}>
        <If when={props.onToggleSidebar}>
          <Button
            label={sidebar()}
            tooltip={sidebar()}
            labelTone="buttonInk"
            icon="sidebar"
            iconOnly
            tone="ghost"
            expanded={!props.collapsed}
            size={control.sm}
            onPress={() => props.onToggleSidebar?.()}
          />
        </If>
        <If when={props.onSearch}>
          <Button
            label={text("search")}
            tooltip={text("search")}
            labelTone="buttonInk"
            icon="search"
            iconOnly
            tone="ghost"
            size={control.sm}
            onPress={() => props.onSearch?.()}
          />
        </If>
        <If when={props.onCreate}>
          <Button
            label={props.createLabel ?? text("newGroup")}
            tooltip={props.createLabel}
            labelTone="buttonInk"
            icon="pencil"
            iconOnly
            tone="ghost"
            size={control.sm}
            onPress={() => props.onCreate?.()}
          />
        </If>
        <If when={props.onAppearance}>
          <Button
            label={text("appearance")}
            tooltip={text("appearance")}
            labelTone="buttonInk"
            icon="palette"
            iconOnly
            tone="ghost"
            size={control.sm}
            onPress={() => props.onAppearance?.()}
          />
        </If>
        <If when={props.onClose}>
          <Button
            label={text("close")}
            tooltip={text("close")}
            labelTone="buttonInk"
            icon="close"
            iconOnly
            tone="ghost"
            exit
            size={control.sm}
            style={captionButton(skin(), true)}
            onPress={() => props.onClose?.()}
          />
        </If>
      </Palette.Provider>
      <If when={props.workspace}>
        <View
          style={{
            ...row,
            flex: 1,
            minWidth: 0,
            justifyContent: "flex-end",
            gap: space[8],
            marginHorizontal: space[8],
          }}
        >
          {props.children}
        </View>
        <If when={props.win}>
          {(native) => <WindowControls win={native()} />}
        </If>
      </If>
    </View>
  );
}
