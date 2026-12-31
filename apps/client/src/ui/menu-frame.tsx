import { menuSheetSurface, popupSurface } from "./popup-surface";
import {
  type JSX,
  type ViewRef,
  type ViewStyle,
  context,
  effect,
  platform,
  reduceMotion,
  safeArea,
  signal,
  View,
} from "nsh";
import { type Layout, colors, focusRing, Screen } from "./theme";

import { Menu, MenuItem as BaseMenuItem, Popover, Submenu } from "nsh/base";
import { Sheet, SheetContent } from "shadcn-nsh/sheet";
import { MenuItem, MenuSeparator } from "shadcn-nsh/menu";
import { trackPopup } from "./behaviors/dismissable";
import { uiText } from "../i18n";
import { Compact } from "./density";
import { EmptyMenu } from "./empty";
import { hoverFade, menuMotion, pressFade } from "./motion";
import { screenInsets } from "./safe-area";
import { SmoothScroll } from "./smooth-scroll";

import { icon, radius, space, weight } from "./tokens";
import { Icon, Label } from "./text";
import { canHover, touchScreen, touchRow } from "./pointer";

/** The grabber atop a phone sheet. */
const grabberWidth = 36;
/** How much of the screen a phone's menu sheet may take. */
const sheetMaxHeight = "80%";
/** A popup's hover fill is a chip inside the menu, this far in from its sides. */
const chipInset = space[4];

/** Phone menus share one bottom inset. The list inside owns scrolling. */
export function MenuSheet(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sheetStyle?: ViewStyle;
  children: JSX.Element;
}): JSX.Element {
  const c = colors();
  const surfaceInsets = screenInsets();
  const bottomInset = (): number =>
    Math.max(safeArea().bottom, surfaceInsets().bottom);
  const sheetStyle = (): ViewStyle => {
    const baseBottom =
      typeof props.sheetStyle?.paddingBottom === "number"
        ? props.sheetStyle.paddingBottom
        : space[8];
    return {
      width: "100%",
      paddingTop: 0,
      paddingLeft: 0,
      paddingRight: 0,
      gap: 0,
      ...menuSheetSurface(c()),
      ...props.sheetStyle,
      paddingBottom: baseBottom + bottomInset(),
    };
  };
  return (
    <Sheet open={props.open} onOpenChange={props.onOpenChange}>
      <SheetContent
        side="bottom"
        scroll={false}
        style={{ ...sheetStyle(), maxHeight: sheetMaxHeight }}
        backdropStyle={{ backgroundColor: c().sheetScrim }}
      >
        {props.children}
      </SheetContent>
    </Sheet>
  );
}

type MenuPresentation = "sheet" | "popup";

/** Layout chooses the presentation, including on tablets and foldables. */
export function menuPresentation(layout: Layout): MenuPresentation {
  return layout === "phone" ? "sheet" : "popup";
}

type MenuEngine = "menu" | "popover" | "sheet";

export function menuEngine(
  presentation: MenuPresentation,
  desktop: boolean = platform.desktop,
): MenuEngine {
  if (presentation === "popup") {
    return desktop ? "menu" : "popover";
  }
  return "sheet";
}

interface MenuPage {
  id: string;
  title: string;
  content: () => JSX.Element | undefined;
}

const MenuHost = context<{
  native: boolean;
  sheet: boolean;
  close: () => void;
  openPage: (page: MenuPage) => void;
}>({
  native: true,
  sheet: false,
  close: () => {},
  openPage: () => {},
});

/** Whether the menu around it is a sheet: rows take the sheet's padding. */
export function inSheet(): boolean {
  return MenuHost().sheet;
}

/** The grabber at the top of a sheet. */
function Grabber(): JSX.Element {
  const c = colors();
  return (
    <View
      testID="menu-grabber"
      style={{
        alignItems: "center",
        paddingTop: space[8],
        paddingBottom: space[4],
      }}
    >
      <View
        style={{
          width: grabberWidth,
          height: space[4],
          backgroundColor: c().strong,
        }}
      />
    </View>
  );
}

/**
 * A menu its trigger opens, shown as the layout says (`menuPresentation`): a
 * phone's sheet at the bottom with a grabber, else a popup at the trigger in
 * `popupStyle`. Its rows are `MenuRow`s, its rules `MenuRule`s, its submenus
 * `MenuSub`s.
 */
export function MenuFrame(props: {
  trigger: JSX.Element;
  /** Accessible name for the sheet's outer trigger button when `trigger` does not carry its own `role="button"`. */
  label?: string | undefined;
  /** The popup's look: width, border, padding. */
  popupStyle: ViewStyle;
  /** The sheet's, over its full width, top rule and canvas. */
  sheetStyle?: ViewStyle;
  /** Drawn under the sheet's grabber, such as a title row. */
  sheetHeader?: JSX.Element;
  /** Pinned above the scrollable rows in both popups and sheets (e.g. a search field). */
  header?: JSX.Element;
  align?: "start" | "end";
  /** Open beside a vertical rail. Use Menu's keyboard navigation on the web too. */
  sideMenu?: boolean;
  offset?: number;
  margin?: number;
  /** Open (controlled), with `onOpenChange`; else it keeps its own state. */
  open?: boolean;
  /** The trigger opens nothing. */
  disabled?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** What the menu says while it has no options to choose (one muted line): pass it only then. */
  empty?: string;
  /**
   * The list can be longer than the room under the trigger. Draw the popup
   * ourselves and scroll it: NSH's `Menu` does not.
   */
  scroll?: boolean;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const layout = Screen();
  const sheet = (): boolean => menuPresentation(layout()) === "sheet";
  const engine = (): MenuEngine => {
    if (props.sideMenu === true && !sheet()) {
      return "menu";
    }
    const drawn = menuEngine(menuPresentation(layout()));
    return props.scroll === true && drawn === "menu" ? "popover" : drawn;
  };
  const own = signal(false);
  const opened = (): boolean =>
    props.disabled !== true && (props.open ?? own());
  const change = (next: boolean): void => {
    if (next && props.disabled === true) {
      return;
    }
    own.set(next);
    props.onOpenChange?.(next);
  };
  const close = (): void => {
    change(false);
  };
  // Sheets and popovers show one submenu in place. Native menus open their own flyouts.
  const page = signal<MenuPage | undefined>();
  const back = (): void => {
    page.set(undefined);
  };
  trackPopup(opened);
  effect(() => {
    if (!opened()) {
      back();
    }
  });
  // Backdrop and Escape dismiss the active page before closing the menu.
  const asked = (next: boolean): void => {
    if (!next && page()) {
      back();
    } else {
      change(next);
    }
  };
  const rise = () => menuMotion(props.align ?? "start", reduceMotion());
  const popupStyle = (): ViewStyle => ({
    ...popupSurface(c()),
    overflow: "hidden",
    ...props.popupStyle,
    ...rise().style,
  });
  const popupMaxHeight = (): number | undefined => {
    const available = room();
    const explicit =
      typeof props.popupStyle?.maxHeight === "number"
        ? props.popupStyle.maxHeight
        : undefined;
    if (available !== undefined && explicit !== undefined) {
      return Math.min(available, explicit);
    }
    return available ?? explicit;
  };
  // The popover's rows scroll within the room on its side, as a menu's do.
  const room = signal<number | undefined>();
  const contentBody = (native: boolean): JSX.Element => (
    <Compact>
      {/* Keep the root mounted so Back preserves the rows' local state. */}
      <View testID="menu-root" style={{ display: page() ? "none" : undefined }}>
        {props.children}
        <If when={props.empty}>
          {(text) => <NoMenuChoices text={text()} native={native} />}
        </If>
      </View>
      <If when={page()}>
        {(active) => (
          <View testID={`menu-page:${active().id}`}>
            <If when={!sheet()}>
              <MenuBack title={active().title} onBack={back} />
            </If>
            {active().content()}
          </View>
        )}
      </If>
    </Compact>
  );
  const host = (native: boolean) => ({
    native,
    sheet: sheet(),
    close,
    openPage: (next: MenuPage) => {
      if (!native) {
        page.set(next);
      }
    },
  });
  const viaMenu = (): JSX.Element => (
    <Menu
      placement={props.sideMenu === true ? "right" : "bottom"}
      align={props.align ?? "start"}
      offset={props.offset ?? space[4]}
      margin={props.margin ?? space[8]}
      open={props.disabled === true ? false : props.open}
      onOpenChange={(event) => {
        asked(event.open);
      }}
      popupStyle={popupStyle()}
      popupStartingStyle={rise().starting}
      popupEndingStyle={rise().ending}
      backdropStyle={{ backgroundColor: c().sheetScrim }}
      trigger={props.trigger}
    >
      <MenuHost.Provider value={host(true)}>
        {contentBody(true)}
      </MenuHost.Provider>
    </Menu>
  );
  const viaPopover = (): JSX.Element => (
    <MenuHost.Provider value={host(false)}>
      <Popover
        placement="bottom"
        align={props.align ?? "start"}
        offset={props.offset ?? space[4]}
        margin={props.margin ?? space[8]}
        open={opened()}
        onOpenChange={(event) => {
          asked(event.open);
        }}
        onPosition={(event) => {
          room.set(event.available.height);
        }}
        popupStyle={{ ...popupStyle(), maxHeight: popupMaxHeight() }}
        popupStartingStyle={rise().starting}
        popupEndingStyle={rise().ending}
        trigger={props.trigger}
      >
        <If when={!page() && props.header}>
          <Compact>{props.header}</Compact>
        </If>
        <SmoothScroll
          role="menu"
          style={{
            maxHeight: props.header ? undefined : popupMaxHeight(),
            flexShrink: 1,
            minHeight: 0,
          }}
          scrollbar={props.scroll === true}
        >
          {contentBody(false)}
        </SmoothScroll>
      </Popover>
    </MenuHost.Provider>
  );
  // One node. A phone sheet is the trigger and a closed sheet; in a row that spaces its
  // children out, those two shared the gap and the trigger stood in the middle.
  const viaSheet = (): JSX.Element => (
    <View style={{ flexShrink: 1, minWidth: 0, maxWidth: "100%" }}>
      <If
        when={props.label}
        else={
          <View
            onPress={() => {
              change(!opened());
            }}
            style={{ minWidth: 0 }}
          >
            {props.trigger}
          </View>
        }
      >
        {(label) => (
          <View
            role="button"
            accessibilityLabel={label()}
            accessibilityState={{ expanded: opened() }}
            onPress={() => {
              change(!opened());
            }}
            focusVisibleStyle={focusRing(c())}
            style={{ minWidth: 0 }}
          >
            {props.trigger}
          </View>
        )}
      </If>
      {/* The sheet renders children in a top layer, so provide its menu host around it. */}
      <MenuHost.Provider value={host(false)}>
        <MenuSheet
          open={opened()}
          onOpenChange={asked}
          sheetStyle={props.sheetStyle}
        >
          <Grabber />
          <If when={page()} else={props.sheetHeader}>
            {(active) => <MenuBack title={active().title} onBack={back} />}
          </If>
          <If when={!page() && props.header}>
            <Compact>{props.header}</Compact>
          </If>
          <SmoothScroll
            role="menu"
            style={{ flexShrink: 1, minHeight: 0 }}
            scrollbar={props.scroll === true}
          >
            {contentBody(false)}
          </SmoothScroll>
        </MenuSheet>
      </MenuHost.Provider>
    </View>
  );
  return (
    <If
      when={engine() === "menu"}
      else={
        <If when={engine() === "popover"} else={viaSheet()}>
          {viaPopover()}
        </If>
      }
    >
      {viaMenu()}
    </If>
  );
}

/**
 * The row above a submenu's page: Back, and the page's name. In a sheet it stands where the
 * menu's own title row does, under the grabber; in a popover it is the first row.
 */
function MenuBack(props: { title: string; onBack: () => void }): JSX.Element {
  const c = colors();
  return (
    <View
      testID="menu-back"
      style={{
        flexDirection: "row",
        alignItems: "center",
        height: touchScreen ? touchRow : space[32],
        paddingLeft: space[8],
        paddingRight: space[16],
        gap: space[4],
      }}
    >
      <View
        role="button"
        accessibilityLabel={uiText("back")}
        accessibilityDescription={props.title}
        onPress={props.onBack}
        hoverStyle={canHover ? { backgroundColor: c().selected } : undefined}
        activeStyle={{ backgroundColor: c().selected }}
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          flexDirection: "row",
          alignItems: "center",
          height: touchScreen ? touchRow : space[32],
          paddingHorizontal: space[8],
          borderRadius: radius.md,
          cursor: "pointer",
          ...hoverFade(),
        }}
      >
        <Icon name="arrowLeft" size={icon.md} />
      </View>
      <Label weight={weight.medium} lines={1} style={{ flex: 1 }}>
        {props.title}
      </Label>
    </View>
  );
}

/** A menu with nothing to choose: one muted line, no art, no button. In a menu the platform
 * draws, a disabled item holds it. */
function NoMenuChoices(props: { text: string; native: boolean }): JSX.Element {
  const line = (
    <EmptyMenu
      title={props.text}
      style={inSheet() ? { paddingHorizontal: space[16] } : undefined}
    />
  );
  return (
    <If when={props.native} else={line}>
      <MenuItem disabled accessibilityLabel={props.text}>
        {line}
      </MenuItem>
    </If>
  );
}

/**
 * A row of a `MenuFrame`: NSH's `MenuItem` where its `Menu` draws the menu,
 * else a pressable row that chooses and closes the popover or sheet. Its hover
 * fill is a chip inside the menu, not a band across it: in a popover the row
 * sits `chipInset` in from the sides and gives up as much of its own padding,
 * so its text is where it always was.
 */
export function MenuRow(props: {
  label: string;
  /** A second line screen readers say, such as a status's hint. */
  description?: string;
  role?: "menuitem" | "menuitemradio";
  checked?: boolean;
  disabled?: boolean;
  /** Choosing it closes the menu (yes, unless it opens something of the menu's own). */
  closeOnSelect?: boolean;
  ref?: (node: ViewRef | null) => void;
  style: ViewStyle;
  onSelect: () => void;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const host = MenuHost();
  const hover = canHover ? { backgroundColor: c().selected } : undefined;
  const fill = { backgroundColor: c().selected, borderRadius: radius.sm };
  const pad = props.style.paddingHorizontal;
  const chip =
    !host.sheet && typeof pad === "number"
      ? {
          paddingHorizontal: Math.max(pad - chipInset, 0),
          marginHorizontal: chipInset,
          borderRadius: radius.sm,
        }
      : {};
  return (
    <If
      when={host.native}
      else={
        <View
          ref={props.ref}
          role={props.role ?? "menuitem"}
          accessibilityLabel={props.label}
          accessibilityDescription={props.description}
          accessibilityState={{
            checked: props.checked,
            disabled: props.disabled,
          }}
          disabled={props.disabled}
          onPress={() => {
            if (props.closeOnSelect !== false) {
              host.close();
            }
            props.onSelect();
          }}
          hoverStyle={host.sheet ? hover : canHover ? fill : undefined}
          activeStyle={pressFade(host.sheet ? (hover ?? {}) : fill)}
          focusVisibleStyle={focusRing(c(), "inset")}
          style={{ cursor: "pointer", ...props.style, ...chip, ...hoverFade() }}
        >
          {props.children}
        </View>
      }
    >
      <If
        when={props.role === "menuitemradio" || props.checked !== undefined}
        else={
          <MenuItem
            disabled={props.disabled}
            closeOnSelect={props.closeOnSelect}
            accessibilityLabel={props.label}
            accessibilityDescription={props.description}
            style={{ ...props.style, ...chip }}
            hoverStyle={canHover ? fill : undefined}
            onSelect={props.onSelect}
          >
            {props.children}
          </MenuItem>
        }
      >
        <BaseMenuItem
          disabled={props.disabled}
          role={props.role ?? "menuitem"}
          checked={props.checked}
          closeOnSelect={props.closeOnSelect}
          accessibilityLabel={props.label}
          accessibilityDescription={props.description}
          style={{ ...props.style, ...chip }}
          hoverStyle={canHover ? fill : undefined}
          indicatorStyle={{ width: 0 }}
          onSelect={props.onSelect}
        >
          {props.children}
        </BaseMenuItem>
      </If>
    </If>
  );
}

/** A rule between a `MenuFrame`'s groups. */
export function MenuRule(props: { style: ViewStyle }): JSX.Element {
  return (
    <If when={MenuHost().native} else={<View style={props.style} />}>
      <MenuSeparator style={props.style} />
    </If>
  );
}

/** Build a page only when its row is selected. */
export function MenuSub(props: {
  id: string;
  title: string;
  trigger: (open: () => void) => JSX.Element;
  children?: JSX.Element;
}): JSX.Element {
  const host = MenuHost();
  const open = (): void => {
    host.openPage({
      id: props.id,
      title: props.title,
      content: () => props.children,
    });
  };
  if (host.native) {
    return <Submenu trigger={props.trigger(open)}>{props.children}</Submenu>;
  }
  return props.trigger(open);
}
