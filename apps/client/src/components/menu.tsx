import type { JSX, ViewRef, ViewStyle } from "nsh";
import type { Layout } from "./theme";
import {
  cleanup,
  context,
  effect,
  platform,
  reduceMotion,
  safeArea,
  signal,
  View,
} from "nsh";
import { hoverFade, pressFade } from "./motion";
import {
  Menu,
  MenuItem,
  MenuSeparator,
  Popover,
  Sheet,
  Submenu,
} from "nsh/base";
import { trackPopup } from "../ui/behaviors/dismissable";
import { uiText } from "../i18n";
import { Compact } from "./density";
import { EmptyState } from "./empty-state";
import { menuMotion } from "./motion";
import { screenInsets } from "./safe-area";
import { SmoothScroll } from "./smooth-scroll";
import { colors, focusRing, Screen } from "./theme";
import { control, icon, radius, shadow, space, weight } from "./tokens";
import { Icon, Label } from "./text";

/** The grabber atop a phone sheet. */
const grabberWidth = 36;
/** How much of the screen a phone's menu sheet may take. */
const sheetMaxHeight = "80%";
/** A popup's hover fill is a chip inside the menu, this far in from its sides. */
const chipInset = space[4];

/** How a menu shows: a sheet at the bottom of the screen, or a popup at its trigger. */
type MenuPresentation = "sheet" | "popup";

/**
 * How a menu shows in a layout. The layout decides, not the platform: a
 * phone's menu is the design's sheet at the bottom (full width, a grabber,
 * 52pt rows); a tablet's and a desktop's is a popup at the trigger, so an
 * iPad or an unfolded foldable, which draw the tablet layout, get the popup.
 */
export function menuPresentation(layout: Layout): MenuPresentation {
  return layout === "phone" ? "sheet" : "popup";
}

/** The NSH component that draws a menu. */
type MenuEngine = "menu" | "popover" | "sheet";

/**
 * Which NSH component draws a presentation on this platform. A popup is
 * NSH's `Menu` on a desktop and a `Popover` on touch. A sheet is always
 * `Sheet`: unlike NSH's `Menu`, it lets a short menu keep the same framing
 * and minimum height as a long one.
 */
export function menuEngine(
  presentation: MenuPresentation,
  desktop: boolean = platform.desktop,
): MenuEngine {
  if (presentation === "popup") return desktop ? "menu" : "popover";
  return "sheet";
}

interface MediaQueryHost {
  matchMedia?: (query: string) => { matches: boolean };
}

/** Whether a browser's primary pointer matches `query`, else `fallback`. */
function pointerMatches(query: string, fallback: boolean) {
  if (platform.os !== "web") return fallback;
  const match = (globalThis as MediaQueryHost).matchMedia?.(query);
  return match ? match.matches : fallback;
}

/**
 * A finger is the pointer: menu rows and tap areas grow to the touch size,
 * whatever the layout (it does not change how a menu shows).
 */
export const touchScreen = pointerMatches(
  "(pointer: coarse)",
  !platform.desktop,
);

/**
 * The pointer can rest over a view, so hover feedback means something there;
 * a touch would leave it behind. NSH reports no pointer capability, so a
 * native app counts its desktops (a mouse), a browser asks its media query.
 */
export const canHover = pointerMatches("(hover: hover)", platform.desktop);

/** The least height of a menu row a finger presses, in a popup. */
export const touchRow = control.touch;

/** Expand a compact control's hit area without moving the surrounding labels. */
export function touchSlop(height: ViewStyle["height"], coarse = touchScreen) {
  if (!coarse || typeof height !== "number" || height >= control.touch)
    return undefined;
  return Math.ceil((control.touch - height) / 2);
}

/** What a submenu's page holds: its title, and its rows, built on demand. */
interface MenuPage {
  title: string;
  content: () => JSX.Element | undefined;
}

/** The menu around a `MenuRow`: whether NSH's `Menu` draws it, how it shows, and how to close it. */
const MenuHost = context<{
  native: boolean;
  sheet: boolean;
  close: () => void;
  /** The submenu page shown in place of the root's rows, by its id; none at the root. */
  page: () => string | undefined;
  /** Shows a submenu's page in place (a sheet and a popover; NSH's `Menu` opens a flyout instead). */
  push: (id: string) => void;
  /** Back a page; at the root, closes the menu. */
  back: () => void;
  /** Where a `MenuSub` leaves its page, by id, for as long as it is drawn at the root. */
  pages: Map<string, MenuPage>;
}>({
  native: true,
  sheet: false,
  close: () => {},
  page: () => undefined,
  push: () => {},
  back: () => {},
  pages: new Map(),
});

/** Whether the menu around it is a sheet: rows take the sheet's padding. */
export function inSheet() {
  return MenuHost().sheet;
}

/** The menu around a row: to open a submenu's page, go back, or close, as the engine does it. */
export function useMenu() {
  return MenuHost();
}

/** The grabber at the top of a sheet. */
function Grabber() {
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
}) {
  const c = colors();
  const layout = Screen();
  const sheet = () => menuPresentation(layout()) === "sheet";
  const engine = () => {
    if (props.sideMenu && !sheet()) return "menu";
    const drawn = menuEngine(menuPresentation(layout()));
    return props.scroll && drawn === "menu" ? "popover" : drawn;
  };
  const own = signal(false);
  const opened = () => !props.disabled && (props.open ?? own());
  const change = (next: boolean) => {
    if (next && props.disabled) return;
    own.set(next);
    props.onOpenChange?.(next);
  };
  const close = () => change(false);
  // The page of a submenu shown in place of the root's rows (DESIGN §11: a submenu in a sheet or
  // a popover replaces the page and has a back header). At the root, Back closes the menu.
  const page = signal<string | undefined>(undefined);
  const pages = new Map<string, MenuPage>();
  const back = () => (page() ? page.set(undefined) : close());
  trackPopup(opened);
  // A menu that closed is at its root next time.
  effect(() => {
    if (!opened()) page.set(undefined);
  });
  /** A close asked from outside the rows (the backdrop, Escape) leaves a page before the menu. */
  const asked = (next: boolean) => {
    if (!next && page()) {
      page.set(undefined);
      return;
    }
    change(next);
  };
  const surfaceInsets = screenInsets();
  const bottomInset = () => Math.max(safeArea().bottom, surfaceInsets().bottom);
  // A popup grows out of its trigger's corner and goes back into it.
  const rise = () => menuMotion(props.align ?? "start", reduceMotion());
  // A popup floats, whoever opens it: crisp Tone UI menu corner (`radius.md`), subtle hairline
  // border (`border`), canvas surface, and popover shadow. A phone's sheet keeps its own edge.
  const popupStyle = (): ViewStyle => ({
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: c().border,
    backgroundColor: c().canvas,
    overflow: "hidden",
    boxShadow: shadow().popover,
    ...props.popupStyle,
    ...rise().style,
  });
  const popupMaxHeight = () => {
    const available = room();
    const explicit =
      typeof props.popupStyle?.maxHeight === "number"
        ? props.popupStyle.maxHeight
        : undefined;
    if (available !== undefined && explicit !== undefined)
      return Math.min(available, explicit);
    return available ?? explicit;
  };
  const sheetStyle = (): ViewStyle => {
    const baseBottom =
      typeof props.sheetStyle?.paddingBottom === "number"
        ? props.sheetStyle.paddingBottom
        : space[8];
    return {
      width: "100%",
      borderTopWidth: 1,
      borderColor: c().strong,
      backgroundColor: c().canvas,
      ...props.sheetStyle,
      paddingBottom: baseBottom + bottomInset(),
    };
  };
  // The popover's rows scroll within the room on its side, as a menu's do.
  const room = signal<number | undefined>(undefined);
  const shown = () => {
    const id = page();
    return id ? pages.get(id) : undefined;
  };
  const contentBody = (native: boolean) => (
    <Compact>
      {/* The root stays mounted while a page is shown, so its `MenuSub`s keep their pages
          here; it is only not drawn. */}
      <View
        testID="menu-root"
        style={{ display: shown() ? "none" : undefined }}
      >
        {props.children}
        <If when={props.empty}>
          {(text) => <MenuEmpty text={text()} native={native} />}
        </If>
      </View>
      <If when={page()}>
        {(id) => (
          <View testID={`menu-page:${id()}`}>
            <If when={!sheet()}>
              <MenuBack title={pages.get(id()!)?.title ?? ""} onBack={back} />
            </If>
            {pages.get(id()!)?.content()}
          </View>
        )}
      </If>
    </Compact>
  );
  const host = (native: boolean) => ({
    native,
    sheet: sheet(),
    close,
    page: () => page(),
    push: (id: string) => {
      if (!native) page.set(id);
    },
    back,
    pages,
  });
  const content = (native: boolean) => (
    <MenuHost.Provider value={host(native)}>
      {contentBody(native)}
    </MenuHost.Provider>
  );
  const viaMenu = () => (
    <Menu
      placement={props.sideMenu ? "right" : "bottom"}
      align={props.align ?? "start"}
      offset={props.offset ?? space[4]}
      margin={props.margin ?? space[8]}
      open={props.disabled ? false : props.open}
      onOpenChange={(event) => asked(event.open)}
      popupStyle={sheet() ? sheetStyle() : popupStyle()}
      popupStartingStyle={sheet() ? undefined : rise().starting}
      popupEndingStyle={sheet() ? undefined : rise().ending}
      backdropStyle={{ backgroundColor: c().sheetScrim }}
      trigger={props.trigger}
    >
      {content(true)}
    </Menu>
  );
  const viaPopover = () => (
    <MenuHost.Provider value={host(false)}>
      <Popover
        placement="bottom"
        align={props.align ?? "start"}
        offset={props.offset ?? space[4]}
        margin={props.margin ?? space[8]}
        open={opened()}
        onOpenChange={(event) => asked(event.open)}
        onPosition={(event) => room.set(event.available.height)}
        popupStyle={{ ...popupStyle(), maxHeight: popupMaxHeight() }}
        popupStartingStyle={rise().starting}
        popupEndingStyle={rise().ending}
        trigger={props.trigger}
      >
        <If when={!shown() && props.header}>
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
  const viaSheet = () => (
    <View style={{ flexShrink: 1, minWidth: 0, maxWidth: "100%" }}>
      <If
        when={props.label}
        else={
          <View onPress={() => change(!opened())} style={{ minWidth: 0 }}>
            {props.trigger}
          </View>
        }
      >
        {(label) => (
          <View
            role="button"
            accessibilityLabel={label()}
            accessibilityState={{ expanded: opened() }}
            onPress={() => change(!opened())}
            focusVisibleStyle={focusRing(c())}
            style={{ minWidth: 0 }}
          >
            {props.trigger}
          </View>
        )}
      </If>
      {/* The sheet renders children in a top layer, so provide its menu host around it. */}
      <MenuHost.Provider value={host(false)}>
        <Sheet
          side="bottom"
          open={opened()}
          onOpenChange={(event) => asked(event.open)}
          popupStyle={{ ...sheetStyle(), maxHeight: sheetMaxHeight }}
          backdropStyle={{ backgroundColor: c().sheetScrim }}
        >
          <Grabber />
          <If when={shown()} else={props.sheetHeader}>
            {(shown) => <MenuBack title={shown().title} onBack={back} />}
          </If>
          <If when={!shown() && props.header}>
            <Compact>{props.header}</Compact>
          </If>
          <SmoothScroll
            role="menu"
            style={{ flexShrink: 1, minHeight: 0 }}
            scrollbar={props.scroll === true}
          >
            {contentBody(false)}
          </SmoothScroll>
        </Sheet>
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
function MenuBack(props: { title: string; onBack: () => void }) {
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
function MenuEmpty(props: { text: string; native: boolean }) {
  const line = (
    <EmptyState
      size="menu"
      status="empty"
      loading={null}
      error={null}
      empty={{ title: props.text }}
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
}) {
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
            if (props.closeOnSelect !== false) host.close();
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
      <MenuItem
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
      </MenuItem>
    </If>
  );
}

/** A rule between a `MenuFrame`'s groups. */
export function MenuRule(props: { style: ViewStyle }) {
  return (
    <If when={MenuHost().native} else={<View style={props.style} />}>
      <MenuSeparator style={props.style} />
    </If>
  );
}

/**
 * A submenu of a `MenuFrame`: `trigger` is its row at the root, `children` its rows. Where NSH's
 * `Menu` draws the menu, NSH's `Submenu` opens them beside the trigger; in a sheet or a popover
 * the page replaces the root's rows in place, under a back header (DESIGN §11), and Back at the
 * root closes the menu. `id` names the page; `title` is what the back header says.
 */
export function MenuSub(props: {
  id: string;
  title: string;
  /** The row at the root. It opens the page itself where the menu is not NSH's (`useMenu`). */
  trigger: JSX.Element;
  children?: JSX.Element;
}) {
  const host = MenuHost();
  // Its page is left with the menu for as long as the row is drawn (the root stays mounted
  // while a page is shown, so this holds then too).
  const content = () => props.children;
  host.pages.set(props.id, { title: props.title, content });
  cleanup(() => {
    if (host.pages.get(props.id)?.content === content)
      host.pages.delete(props.id);
  });
  if (host.native)
    return <Submenu trigger={props.trigger}>{props.children}</Submenu>;
  return props.trigger;
}
