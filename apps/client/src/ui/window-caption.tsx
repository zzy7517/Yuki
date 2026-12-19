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
import {
  chromeBackdrop,
  desktopTranslucent,
  nativeWindowControls,
  trafficLightWidth,
  WindowControls,
} from "./desktop-frame";

/** Search, appearance, and the sidebar toggle. One cluster, so the quiet bar can park it at the end. */
function CaptionActions(props: {
  collapsed?: boolean;
  onToggleSidebar?: () => void;
  createLabel?: string;
  onCreate?: () => void;
  onClose?: () => void;
  onSearch?: () => void;
  onAppearance?: () => void;
}): JSX.Element {
  const skin = Skin();
  const text = useText();
  const sidebar = () =>
    text(props.collapsed ? "expandSidebar" : "collapseSidebar");
  return (
    <View
      desktop={{ windowDrag: false }}
      style={{ ...row, flexShrink: 0, gap: space[4] }}
    >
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
    </View>
  );
}

/** The workspace owns the desktop frame. Dialog captions only close their dialog. */
export function WindowCaption(props: {
  title: string;
  children?: JSX.Element;
  workspace?: boolean;
  win?: WindowRef;
  collapsed?: boolean;
  /**
   * The portrait and the name. Off when the sidebar already shows them, so the
   * corner is not two faces and two "Yuki"s.
   */
  wordmark?: boolean;
  onToggleSidebar?: () => void;
  createLabel?: string;
  onCreate?: () => void;
  onClose?: () => void;
  onSearch?: () => void;
  onAppearance?: () => void;
}): JSX.Element {
  const skin = Skin();
  const c = colors();
  // The classic captions paint their own grounds, so their title and actions read in white on
  // them; every other skin's caption is a quiet bar of the palette itself, read in its own ink.
  const classicBar = (): boolean => classic(skin());
  const showWordmark = (): boolean => props.wordmark !== false;
  // On macOS the tools follow the traffic lights on the left.
  const trailingActions = (): boolean =>
    !!props.workspace && !classicBar() && !nativeWindowControls;
  const caption = (): {
    ink: string;
    canvas: string;
    input: string;
    surface: string;
    chrome: string;
    selected: string;
    muted: string;
    mutedInk: string;
    faint: string;
    border: string;
    strong: string;
    button: string;
    buttonInk: string;
    brand: string;
    blue: string;
    blueFill: string;
    green: string;
    greenFill: string;
    warning: string;
    warningInk: string;
    warningFill: string;
    warningLine: string;
    red: string;
    redFill: string;
    ring: string;
    selectedSoft: string;
    overlay: string;
    scrim: string;
    sheetScrim: string;
    highlight: string;
    chartInput: string;
    chartOutput: string;
    chartCacheWrite: string;
    chartCacheRead: string;
  } => (classicBar() ? { ...c(), ink: titleInk } : { ...c() });
  // A filled button's ink is the wrong color for a ghost on this bar: in the dark theme it is
  // black, so the icons disappeared into the black caption.
  const controls = (): {
    buttonInk: string;
    selected: string;
    ring: string;
    canvas: string;
    input: string;
    surface: string;
    chrome: string;
    ink: string;
    muted: string;
    mutedInk: string;
    faint: string;
    border: string;
    strong: string;
    button: string;
    brand: string;
    blue: string;
    blueFill: string;
    green: string;
    greenFill: string;
    warning: string;
    warningInk: string;
    warningFill: string;
    warningLine: string;
    red: string;
    redFill: string;
    selectedSoft: string;
    overlay: string;
    scrim: string;
    sheetScrim: string;
    highlight: string;
    chartInput: string;
    chartOutput: string;
    chartCacheWrite: string;
    chartCacheRead: string;
  } =>
    props.workspace
      ? classicBar()
        ? { ...c(), buttonInk: titleInk, ring: titleInk, selected: c().brand }
        : { ...c(), buttonInk: c().ink }
      : captionControls(skin(), c(), !!props.onClose);
  return (
    <View
      testID="window-caption"
      desktop={{ windowDrag: !!props.win }}
      {...chromeBackdrop(skin(), !!props.workspace && !classicBar())}
      style={{
        ...row,
        ...captionStyle(skin(), c(), props.win?.state()?.focused ?? true),
        ...(props.workspace && !classicBar() && desktopTranslucent(skin())
          ? { backgroundColor: c().chrome }
          : {}),
        flexShrink: 0,
        height: captionHeight(skin()),
        paddingLeft: space[8] + trafficLightWidth(props.win),
        paddingRight: space[4],
        gap: space[4],
      }}
    >
      <If when={showWordmark()}>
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
      </If>
      <If when={!trailingActions()}>
        <Palette.Provider value={controls}>
          <CaptionActions
            collapsed={props.collapsed}
            onToggleSidebar={props.onToggleSidebar}
            createLabel={props.createLabel}
            onCreate={props.onCreate}
            onClose={props.onClose}
            onSearch={props.onSearch}
            onAppearance={props.onAppearance}
          />
        </Palette.Provider>
      </If>
      <If when={props.workspace}>
        <View
          style={{
            ...row,
            flex: 1,
            minWidth: 0,
            justifyContent: "flex-end",
            gap: space[8],
            marginHorizontal: showWordmark() ? space[8] : 0,
          }}
        >
          {props.children}
          <If when={trailingActions()}>
            <Palette.Provider value={controls}>
              <CaptionActions
                collapsed={props.collapsed}
                onToggleSidebar={props.onToggleSidebar}
                createLabel={props.createLabel}
                onCreate={props.onCreate}
                onClose={props.onClose}
                onSearch={props.onSearch}
                onAppearance={props.onAppearance}
              />
            </Palette.Provider>
          </If>
        </View>
        <If when={nativeWindowControls ? undefined : props.win}>
          {(native) => <WindowControls win={native()} />}
        </If>
      </If>
    </View>
  );
}
