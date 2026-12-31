import { type Point, View, type JSX } from "nsh";
import { type Destination } from "./routes";
import { glassControl, nativeGlass } from "../ui/glass";
import { pickerTarget } from "../ui/element-picker";
import { uiText, useText } from "../i18n";
import { CornerMark } from "../components/corner-mark";
import { RollingNumber } from "../ui/rolling-number";
import { formatUnread, unreadCap } from "../services/unread";
import {
  UnreadPill,
  type Layout,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  sizes,
  hoverFade,
  border,
  icon,
  radius,
  space,
  weight,
} from "../ui";

/** A destination: a row in the wide sidebar, a cell in the tablet rail, a tab on a phone (the
 * tab bar's height inside its top border). */
const itemHeight = {
  wide: 28,
  /** A section edge to edge in the sidebar, as tall as its header. */
  flush: space[40],
  rail: 48,
  phone: sizes.phoneNav - border.hair,
} as const;
/** Five tabs across a phone. */
const phoneItemWidth = "20%";
export function NavItem(props: {
  item: Destination;
  selected: boolean;
  layout: Layout;
  count?: number;
  onContextMenu?: (event: { position: Point }) => void;
  /** Edge to edge in the sidebar. A section's row (`"row"`) has no line of its own: the
   * sections are one group, and the sidebar draws the one line that ends it. */
  flush?: "row" | "top";
  /** One step down: the section rows under the wordmark. */
  compact?: boolean;
  compactHeight?: number;
  /** Something waits behind this destination (an update to bring): a mark on the icon, named for a reader. */
  dot?: boolean;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  const text = useText();
  const picker = pickerTarget(
    "NavItem",
    "apps/client/src/navigation/nav-item.tsx",
  );
  const wide = (): boolean => props.layout === "desktop";
  const phone = (): boolean => props.layout === "phone";
  /** How many are unread behind this destination, past the cap the way the badge writes it
   * (`99+`); the count's digits roll to a new one in place (`RollingNumber`). */
  const counting = (): number => props.count ?? 0;
  const resolveSize = (): number => {
    if (wide()) {
      return props.compact === true ? icon.sm : icon.md;
    }
    return phone() ? icon.lg : icon.md;
  };
  const itemWidth = (): typeof phoneItemWidth | "100%" | undefined => {
    if (wide()) {
      return undefined;
    }
    return phone() ? phoneItemWidth : "100%";
  };
  const height = (): number => {
    if (!wide()) {
      return phone() ? itemHeight.phone : itemHeight.rail;
    }
    if (props.compact === true) {
      return props.compactHeight ?? space[32];
    }
    return props.flush === undefined ? itemHeight.wide : space[32];
  };
  const labelTone = (): "ink" | "mutedInk" | "muted" => {
    if (props.selected) {
      return "ink";
    }
    return wide() ? "mutedInk" : "muted";
  };
  const labelWeight = (): (typeof weight)[keyof typeof weight] => {
    if (!props.selected) {
      return weight.regular;
    }
    return phone() ? weight.strong : weight.medium;
  };
  return (
    <View
      {...picker}
      role="button"
      accessibilityLabel={
        props.dot === true
          ? `${text(props.item[1])}, ${uiText("updateAvailable")}`
          : text(props.item[1])
      }
      accessibilityState={{ selected: props.selected }}
      onPress={() => {
        props.onPress();
      }}
      onContextMenu={props.onContextMenu}
      hoverStyle={
        nativeGlass && props.selected
          ? undefined
          : {
              backgroundColor:
                wide() && !props.selected ? c().selectedSoft : c().selected,
            }
      }
      focusVisibleStyle={focusRing(c(), wide() ? "inset" : "ring")}
      style={{
        ...(wide() ? row : { alignItems: "center", justifyContent: "center" }),
        height: height(),
        width: itemWidth(),
        flexShrink: 0,
        // Desktop sidebar uses inset menu rows (`marginHorizontal: 8` +
        // `paddingHorizontal: 8` = 16px left & right guides).
        ...(wide()
          ? {
              marginHorizontal: space[8],
              paddingHorizontal: space[8],
              borderRadius: radius.sm,
              ...hoverFade(),
            }
          : { paddingHorizontal: 0 }),
        gap: wide() ? space[8] : space[4],
        backgroundColor:
          props.selected && !phone() ? c().selected : "transparent",
        ...(nativeGlass && props.selected
          ? {
              borderRadius: wide() ? radius.md : radius.pill,
              ...glassControl(false),
            }
          : {}),
        cursor: "pointer",
      }}
    >
      <If
        when={props.dot}
        else={
          <Icon
            name={props.item[2]}
            size={resolveSize()}
            tone={props.selected ? "ink" : "muted"}
            testID={wide() ? `sidebar-nav-icon-${props.item[0]}` : undefined}
          />
        }
      >
        <View
          style={{ position: "relative" }}
          testID={`sidebar-nav-dot-${props.item[0]}`}
        >
          <Icon
            name={props.item[2]}
            size={resolveSize()}
            tone={props.selected ? "ink" : "muted"}
            testID={wide() ? `sidebar-nav-icon-${props.item[0]}` : undefined}
          />
          <CornerMark
            color={c().warning}
            testID={`sidebar-nav-mark-${props.item[0]}`}
          />
        </View>
      </If>
      <Label
        variant={
          wide() ? (props.compact === true ? "small" : "body") : "caption"
        }
        tone={labelTone()}
        weight={labelWeight()}
        style={wide() ? { flex: 1 } : undefined}
      >
        {text(props.item[1])}
      </Label>
      {/* In a row the count is a number at the row's end; over an icon it is the unread pill,
          on the brand (`ui/badge.tsx`). */}
      <If when={counting() > 0}>
        <If
          when={wide()}
          else={
            <UnreadPill
              testID={`sidebar-nav-count-${props.item[0]}`}
              count={counting()}
              roll
              style={{
                position: "absolute",
                top: phone() ? space[8] : space[4],
                left: phone() ? "56%" : "62%",
              }}
            />
          }
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <If
              when={counting() > unreadCap}
              else={
                <RollingNumber
                  value={counting()}
                  variant="small"
                  tone={props.selected ? "ink" : "muted"}
                />
              }
            >
              {/* Past the cap the count is written, not counted (`99+`): the digits roll up to
                  it, and the cap itself is one word. */}
              <Label variant="small" tone={props.selected ? "ink" : "muted"}>
                {formatUnread(counting())}
              </Label>
            </If>
          </View>
        </If>
      </If>
    </View>
  );
}
