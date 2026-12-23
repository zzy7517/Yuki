import type { JSX } from "nsh";
import { signal, View, windowSize } from "nsh";
import {
  colors,
  fill,
  grow,
  Header,
  Icon,
  Label,
  type Layout,
  row,
  SmoothScroll,
} from "../../../components";
import { canHover, touchScreen } from "../../../components/menu";
import {
  avatar,
  border,
  control,
  icon,
  opacity,
  radius,
  sizes,
  space,
  weight,
} from "../../../components/tokens";
import {
  CopyButton,
  CheckControl,
  Selectable,
  SettingCell,
  ToggleSwitch,
} from "../../../ui";
import {
  createDismissable,
  createPressable,
  type createRovingFocus,
} from "../../../ui/behaviors";
import { LibraryGlyph } from "../section";
import {
  type ChipAgent,
  RuntimeShareChips,
  type ShareTargetState,
  TargetFace,
} from "./agent-chips";

/** Left list column width share (~30%) and bounds in wide master-detail mode. */
const masterShare = "30%";
const masterMinWidth = 256;
/** Minimum container width that comfortably fits both list and detail columns. */
const splitPaneMin = 560;
/** Minimum initial window width assumed to be split before the first layout pass. */
const splitWindowMin = 760;
/** Width of the field name column in the Definition card on wide viewports. */
const definitionLabelWidth = 88;
/** Leading icon slot width in the Agents / Runtimes card. */
const agentIconSlot = 28;

export interface StatusTag {
  label: string;
  tone?: "neutral" | "warning" | "red";
}

/** Whether the library page renders side-by-side columns instead of list -> detail push. */
export function useSplitMode(layout: () => Layout) {
  const measured = signal(0);
  const split = () => {
    if (layout() === "phone") return false;
    const width = measured();
    return width > 0
      ? width >= splitPaneMin
      : windowSize().width >= splitWindowMin;
  };
  return {
    split,
    onLayout: (width: number) => measured.set(width),
  };
}

/**
 * Shared master-detail shell for Settings › MCP servers and Settings › Skills.
 * Wide screens show a ~30% `surface` list column and a ~70% `canvas` detail column with
 * independent scrolling. Narrow screens keep the list mounted underneath (preserving scroll,
 * search, filter, and selection) and push the detail view with a Back header and Esc support.
 */
export function LibraryMasterDetail(props: {
  layout: Layout;
  split: boolean;
  onContainerWidth: (width: number) => void;
  title: string;
  count?: number | undefined;
  /** Optional host picker shown in the phone list header. */
  picker?: JSX.Element | undefined;
  /** Actions on the right of the list column's title row (Discover, New, Add). */
  listActions?: JSX.Element | undefined;
  /** Search and filter controls under the list column's title row. */
  toolbar?: JSX.Element | undefined;
  /** Optional banner under the toolbar (e.g. Skills batch update bar). */
  subHeader?: JSX.Element | undefined;
  /** Scrollable body of the left list column. */
  listContent: JSX.Element;
  /** Whether the narrow detail page is currently open over the list. */
  detailOpen: boolean;
  /** Title shown in the narrow detail page's top Header. */
  detailTitle?: string | undefined;
  /** Optional trailing action in the narrow detail page's top Header. */
  detailHeaderActions?: JSX.Element | undefined;
  /** Scrollable body of the right detail pane. */
  detailContent: JSX.Element;
  listScrollTestID?: string | undefined;
  detailScrollTestID?: string | undefined;
  onBack: () => void;
  onCloseDetail: () => void;
}): JSX.Element {
  const c = colors();
  const narrowDetail = () => !props.split && props.detailOpen;
  createDismissable({
    enabled: narrowDetail,
    onDismiss: props.onCloseDetail,
  });

  return (
    <View
      onLayout={(event) => props.onContainerWidth(event.bounds.size.width)}
      style={{
        ...grow,
        ...row,
        alignItems: "stretch",
        backgroundColor: c().canvas,
      }}
    >
      {/* Left list pane: ~30% on wide screens; full width on narrow screens, kept mounted while
          detail is open so scroll position, search, filter, and selection stay intact. */}
      <View
        testID="library-master-pane"
        accessibilityElementsHidden={narrowDetail()}
        style={
          props.split
            ? {
                flexDirection: "column",
                width: masterShare,
                minWidth: masterMinWidth,
                maxWidth: sizes.panel,
                flexShrink: 0,
                backgroundColor: c().surface,
                borderRightWidth: border.hair,
                borderColor: c().border,
              }
            : {
                ...grow,
                flexDirection: "column",
                backgroundColor: c().canvas,
                display: narrowDetail() ? "none" : undefined,
              }
        }
      >
        <If when={!props.split}>
          <Header
            title={props.title}
            layout={props.layout}
            onBack={props.onBack}
            backIconSize={icon.md}
          >
            {props.picker}
          </Header>
        </If>
        <View
          style={{
            paddingHorizontal: space[12],
            paddingTop: space[12],
            paddingBottom: space[8],
            gap: space[8],
            flexShrink: 0,
          }}
        >
          <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
            <View
              style={{
                ...row,
                gap: space[8],
                flex: 1,
                minWidth: 0,
              }}
            >
              <Label weight={weight.strong} tone="mutedInk" lines={1}>
                {props.title}
              </Label>
              <If when={props.count !== undefined && props.count > 0}>
                <Label variant="small" tone="muted" lines={1}>
                  {String(props.count)}
                </Label>
              </If>
            </View>
            <If when={props.listActions}>
              <View style={{ ...row, gap: space[4], flexWrap: "wrap" }}>
                {props.listActions}
              </View>
            </If>
          </View>
          <If when={props.toolbar}>
            <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
              {props.toolbar}
            </View>
          </If>
          {props.subHeader}
        </View>
        <SmoothScroll testID={props.listScrollTestID} style={grow}>
          <View
            style={{
              paddingHorizontal: space[12],
              paddingBottom: space[24],
              gap: space[8],
            }}
          >
            {props.listContent}
          </View>
        </SmoothScroll>
      </View>

      {/* Right detail pane: ~70% independent scroll on wide screens; pushed full-page view on narrow. */}
      <If when={props.split || props.detailOpen}>
        <View
          testID="library-detail-pane"
          style={
            props.split
              ? {
                  ...grow,
                  flexDirection: "column",
                  backgroundColor: c().canvas,
                }
              : {
                  ...fill,
                  flexDirection: "column",
                  backgroundColor: c().canvas,
                }
          }
        >
          <If when={!props.split}>
            <Header
              title={props.detailTitle ?? props.title}
              layout={props.layout}
              onBack={props.onCloseDetail}
              backIconSize={icon.md}
            >
              {props.detailHeaderActions}
            </Header>
          </If>
          <SmoothScroll testID={props.detailScrollTestID} style={grow}>
            <View style={{ paddingBottom: space[32] }}>
              {props.detailContent}
            </View>
          </SmoothScroll>
        </View>
      </If>
    </View>
  );
}

/** Amber capsule badge shown on a list row when an MCP server or skill needs attention. */
export function ProblemPill(props: { label: string }): JSX.Element {
  const c = colors();
  return (
    <View
      style={{
        ...row,
        gap: space[4],
        paddingHorizontal: space[8],
        paddingVertical: space[2],
        borderRadius: radius.pill,
        borderWidth: border.hair,
        borderColor: c().border,
        backgroundColor: c().surface,
        flexShrink: 0,
      }}
    >
      <Icon name="warning" size={icon.sm} tone="warningInk" />
      <Label variant="caption" tone="warningInk" lines={1}>
        {props.label}
      </Label>
    </View>
  );
}

/** Subtle status tag pill used beside runtime/agent names (`未安装`, `未登录`, etc.). */
export function StatusTagPill(props: StatusTag): JSX.Element {
  const c = colors();
  const isWarn = () => props.tone === "warning";
  const isRed = () => props.tone === "red";
  return (
    <View
      style={{
        ...row,
        gap: space[4],
        paddingHorizontal: space[8],
        paddingVertical: space[1],
        borderRadius: radius.pill,
        borderWidth: border.hair,
        borderColor: isRed() ? c().red : c().border,
        backgroundColor: c().surface,
        flexShrink: 0,
      }}
    >
      <If when={isWarn() || isRed()}>
        <Icon
          name="warning"
          size={icon.sm}
          tone={isRed() ? "red" : "warningInk"}
        />
      </If>
      <Label
        variant="caption"
        tone={isWarn() ? "warningInk" : isRed() ? "red" : "muted"}
        lines={1}
      >
        {props.label}
      </Label>
    </View>
  );
}

/**
 * Unified library list row card:
 * Top clickable region selects the item (leading glyph, single-line name + optional badge,
 * protocol/source metadata, narrow-screen chevron).
 * Bottom sibling region renders direct clickable runtime sharing chips so toggling a runtime
 * never triggers row selection and never requires a "Bring in" step.
 */
export function LibraryListRow(props: {
  id: string;
  title: string;
  titleTone?: "ink" | "muted";
  monoTitle?: boolean;
  glyph: "terminal" | "globe" | "book";
  trailing?: JSX.Element | undefined;
  kindText: string;
  agents: readonly ChipAgent[];
  shareStateOf: (agent: ChipAgent) => ShareTargetState;
  shareDisabled?: boolean | undefined;
  shareTestID?: ((agentId: string) => string) | undefined;
  onShareToggle: (agent: ChipAgent, next: boolean) => void;
  onShareLocked?:
    | ((agent: ChipAgent, kind: "native" | "shared") => void)
    | undefined;
  picking?: { checked: boolean; onToggle: () => void } | undefined;
  selected: boolean;
  narrow: boolean;
  roving?: ReturnType<typeof createRovingFocus> | undefined;
  testID?: string | undefined;
  onSelect: () => void;
}): JSX.Element {
  const c = colors();
  const press = createPressable({
    label: () => props.title,
    selected: () => props.selected,
    focusRingKind: "inset",
    hoverBackground: () => (props.selected ? c().selected : c().selectedSoft),
    onPress: () => {
      if (props.picking) {
        props.picking.onToggle();
        return;
      }
      props.roving?.focusId(props.id);
      props.onSelect();
    },
  });

  return (
    <View
      style={{
        borderRadius: radius.lg,
        borderWidth: border.hair,
        borderColor: props.selected ? c().strong : c().border,
        backgroundColor: props.selected ? c().selected : undefined,
        overflow: "hidden",
      }}
    >
      <View
        testID={props.testID}
        ref={(node) => props.roving?.register(props.id, node)}
        focusable={props.roving ? props.roving.isTabStop(props.id) : true}
        role="button"
        accessibilityLabel={props.title}
        accessibilityState={press.accessibilityState()}
        onMouseEnter={press.onMouseEnter}
        onMouseLeave={press.onMouseLeave}
        onPress={press.press}
        hoverStyle={press.hoverStyle()}
        focusVisibleStyle={press.focusVisibleStyle()}
        style={{
          ...row,
          minHeight: touchScreen ? control.touch : undefined,
          gap: space[12],
          paddingHorizontal: space[12],
          paddingTop: space[12],
          paddingBottom: props.agents.length > 0 ? space[8] : space[12],
          cursor: "pointer",
          ...(canHover ? press.fade() : {}),
        }}
      >
        <If
          when={props.picking}
          else={<LibraryGlyph kind={props.glyph} size="md" />}
        >
          {(picking) => (
            <CheckControl
              label={props.title}
              checked={picking().checked}
              size={touchScreen ? control.md : space[24]}
              onChange={() => picking().onToggle()}
            />
          )}
        </If>
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <View style={{ ...row, gap: space[8], minWidth: 0 }}>
            <Label
              mono={props.monoTitle}
              weight={props.selected ? weight.strong : weight.medium}
              tone={props.titleTone ?? "ink"}
              lines={1}
              style={{ flex: 1, minWidth: 0 }}
            >
              {props.title}
            </Label>
            {props.trailing}
          </View>
          <Label variant="caption" tone="muted" lines={1}>
            {props.kindText}
          </Label>
        </View>
        <If when={props.narrow && !props.picking}>
          <Icon name="right" size={icon.sm} tone="faint" />
        </If>
      </View>
      <If when={props.agents.length > 0}>
        <View
          style={{
            paddingHorizontal: space[12],
            paddingBottom: space[12],
          }}
        >
          <RuntimeShareChips
            agents={props.agents}
            stateOf={props.shareStateOf}
            disabled={props.shareDisabled}
            testID={props.shareTestID}
            onToggle={props.onShareToggle}
            onLocked={props.onShareLocked}
          />
        </View>
      </If>
    </View>
  );
}

/**
 * Hero header at the top of the right detail pane:
 * large 40px glyph, bold title + optional marks, secondary protocol/source + status dot + count,
 * and top-right action buttons.
 */
export function LibraryDetailHeader(props: {
  glyph: "terminal" | "globe" | "book";
  title: string;
  badges?: JSX.Element | undefined;
  subtitle: JSX.Element;
  actions?: JSX.Element | undefined;
}): JSX.Element {
  const c = colors();
  return (
    <View
      style={{
        ...row,
        alignItems: "flex-start",
        flexWrap: "wrap",
        gap: space[12],
        paddingHorizontal: space[16],
        paddingTop: space[16],
        paddingBottom: space[16],
        borderBottomWidth: border.hair,
        borderColor: c().border,
      }}
    >
      <View
        style={{
          ...row,
          alignItems: "flex-start",
          gap: space[12],
          flex: 1,
          minWidth: space[64] * 3,
        }}
      >
        <LibraryGlyph kind={props.glyph} size="lg" />
        <View style={{ flex: 1, minWidth: 0, gap: space[4] }}>
          <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
            <Label
              variant="title"
              weight={weight.strong}
              lines={2}
              style={{ flexShrink: 1, minWidth: 0 }}
            >
              {props.title}
            </Label>
            {props.badges}
          </View>
          {props.subtitle}
        </View>
      </View>
      <If when={props.actions}>
        <View
          style={{
            ...row,
            gap: space[8],
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          {props.actions}
        </View>
      </If>
    </View>
  );
}

/** One labeled row inside the Definition `SettingGroup`. Stacks vertically on narrow screens. */
export function DefinitionRow(props: {
  label: string;
  stack?: boolean;
  children: JSX.Element;
}): JSX.Element {
  return (
    <SettingCell
      style={{
        ...(props.stack
          ? { flexDirection: "column", alignItems: "stretch", gap: space[8] }
          : { ...row, alignItems: "flex-start", gap: space[16] }),
        paddingHorizontal: space[16],
        paddingVertical: space[12],
      }}
    >
      <View
        style={
          props.stack
            ? undefined
            : {
                width: definitionLabelWidth,
                flexShrink: 0,
                paddingTop: space[4],
              }
        }
      >
        <Label variant="small" tone="muted">
          {props.label}
        </Label>
      </View>
      <View style={{ flex: 1, minWidth: 0 }}>{props.children}</View>
    </SettingCell>
  );
}

/** Monospace wrapping command / URL box with a safe top-right CopyButton. */
export function CommandBox(props: {
  display: string;
  copyValue: () => string;
  copyLabel: string;
}): JSX.Element {
  const c = colors();
  return (
    <View
      style={{
        ...row,
        alignItems: "flex-start",
        gap: space[8],
        paddingLeft: space[12],
        paddingRight: space[8],
        paddingVertical: space[8],
        borderRadius: radius.md,
        borderWidth: border.hair,
        borderColor: c().border,
        backgroundColor: c().surface,
      }}
    >
      <Selectable style={{ flex: 1, minWidth: 0, paddingTop: space[2] }}>
        <Label variant="small" mono>
          {props.display}
        </Label>
      </Selectable>
      <CopyButton
        value={props.copyValue}
        label={props.copyLabel}
        tooltip={props.copyLabel}
        iconOnly
        tone="ghost"
        size={control.sm}
      />
    </View>
  );
}

/**
 * One agent or runtime row in the right-hand Agents / Runtimes `SettingGroup`:
 * icon, name + status tags, real configuration location or delivery status, and right-aligned switch.
 */
export function LibraryAgentRow(props: {
  faceId: string;
  name: string;
  tags?: readonly StatusTag[] | undefined;
  detail?: string | undefined;
  monoDetail?: boolean | undefined;
  checked: boolean;
  disabled?: boolean | undefined;
  switchLabel?: string | undefined;
  testID?: string | undefined;
  onToggle: (checked: boolean) => void;
}): JSX.Element {
  return (
    <SettingCell
      style={{
        ...row,
        gap: space[12],
        minHeight: touchScreen ? control.touch : space[48],
        paddingHorizontal: space[16],
        paddingVertical: space[12],
      }}
    >
      <View
        style={{
          width: agentIconSlot,
          height: agentIconSlot,
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
          opacity: props.disabled && !props.checked ? opacity.disabled : 1,
        }}
      >
        <TargetFace id={props.faceId} size={avatar.md} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
          <Label
            weight={weight.medium}
            tone={props.disabled && !props.checked ? "muted" : "ink"}
            lines={1}
          >
            {props.name}
          </Label>
          <Each of={props.tags ?? []} key={(tag) => tag.label}>
            {(tag) => <StatusTagPill label={tag().label} tone={tag().tone} />}
          </Each>
        </View>
        <If when={props.detail !== undefined && props.detail !== ""}>
          <Label
            variant="caption"
            tone="muted"
            mono={props.monoDetail}
            lines={2}
          >
            {props.detail ?? ""}
          </Label>
        </If>
      </View>
      <ToggleSwitch
        testID={props.testID}
        label={props.switchLabel ?? props.name}
        checked={props.checked}
        disabled={props.disabled}
        onChange={props.onToggle}
      />
    </SettingCell>
  );
}
