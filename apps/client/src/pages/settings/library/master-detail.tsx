import { type JSX, signal, View, windowSize } from "nsh";

import { canHover, touchScreen } from "../../../ui/pointer";

import {
  CopyButton,
  CheckControl,
  Selectable,
  SettingCell,
  ToggleSwitch,
  colors,
  fill,
  focusRing,
  grow,
  Header,
  Icon,
  Label,
  type Layout,
  row,
  SmoothScroll,
  avatar,
  border,
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
  weight,
} from "../../../ui";
import {
  createDismissable,
  type createRovingFocus,
} from "../../../ui/behaviors";
import { LibraryGlyph } from "../section";
import { SettingsPageHeader } from "../layout";
import {
  type ChipAgent,
  RowShareControl,
  type ShareTargetState,
  TargetFace,
} from "./agent-chips";

/** Left list column width share (~30%) and bounds in wide master-detail mode. */
const masterShare = "30%";
const masterMinWidth = 256;
const masterMaxWidth = 400;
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
export function useSplitMode(layout: () => Layout): {
  split: () => boolean;
  onLayout: (width: number) => void;
} {
  const measured = signal(0);
  const split = (): boolean => {
    if (layout() === "phone") {
      return false;
    }
    const width = measured();
    return width > 0
      ? width >= splitPaneMin
      : windowSize().width >= splitWindowMin;
  };
  return {
    split,
    onLayout: (width: number) => {
      measured.set(width);
    },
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
  /** Host tabs below the page header, spanning both panes on wide screens. */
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
  const narrowDetail = (): boolean => !props.split && props.detailOpen;
  createDismissable({
    enabled: narrowDetail,
    onDismiss: props.onCloseDetail,
  });

  const wideTabs = (): JSX.Element => props.layout !== "phone" && props.picker;
  const panes = (): JSX.Element => (
    <View
      onLayout={(event) => {
        props.onContainerWidth(event.bounds.size.width);
      }}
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
                maxWidth: masterMaxWidth,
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
        <If when={!props.split && !wideTabs()}>
          <Header
            title={props.title}
            count={props.picker ? props.count : undefined}
            layout={props.layout}
            onBack={props.layout === "phone" ? props.onBack : undefined}
            backIconSize={icon.md}
          />
          <If when={props.picker && props.listActions}>
            <View
              style={{
                ...row,
                justifyContent: "flex-end",
                gap: space[4],
                paddingHorizontal: space[16],
                paddingTop: space[8],
                flexWrap: "wrap",
              }}
            >
              {props.listActions}
            </View>
          </If>
          {props.picker}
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
          <If when={!props.picker}>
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
          </If>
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
  return (
    <>
      <If when={wideTabs()}>
        {(tabs) => (
          <View style={{ paddingTop: space[16], flexShrink: 0 }}>
            <SettingsPageHeader
              title={props.title}
              count={props.count}
              actions={props.listActions}
              phone={props.layout === "tablet"}
            />
            {tabs()}
          </View>
        )}
      </If>
      {panes()}
    </>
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
  const isWarn = (): boolean => props.tone === "warning";
  const isRed = (): boolean => props.tone === "red";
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

/** Amber difference pill shown on a merged row when another runtime defines a different config under the same name. */
export function DiffPill(props: {
  label: string;
  testID?: string | undefined;
}): JSX.Element {
  const c = colors();
  return (
    <View
      testID={props.testID}
      style={{
        ...row,
        gap: space[4],
        paddingHorizontal: space[8],
        paddingVertical: space[2],
        borderRadius: radius.pill,
        borderWidth: border.hair,
        borderColor: c().warningLine,
        backgroundColor: c().surface,
        flexShrink: 1,
        minWidth: 0,
      }}
    >
      <Label variant="caption" tone="warningInk" lines={1}>
        {props.label}
      </Label>
    </View>
  );
}

/** Compact bordered group container for hairline-separated library list rows. */
export function LibraryListGroup(props: {
  children: JSX.Element;
  roving?: ReturnType<typeof createRovingFocus> | undefined;
}): JSX.Element {
  const c = colors();
  return (
    <View
      captureKeys={props.roving?.captureKeys}
      onKeyDown={props.roving?.onKeyDown}
      style={{
        borderRadius: radius.xl,
        boxShadow: shadow().card,
        borderWidth: border.hair,
        borderColor: c().border,
        backgroundColor: c().canvas,
        overflow: "hidden",
      }}
    >
      {props.children}
    </View>
  );
}

/** Progressive reveal footer at the bottom of a long `LibraryListGroup` (`Show N more` / `Show less`). */
export function LibraryFoldFooter(props: {
  label: string;
  expanded?: boolean | undefined;
  testID?: string | undefined;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      testID={props.testID ?? "library-fold-toggle"}
      role="button"
      accessibilityLabel={props.label}
      accessibilityState={{ expanded: props.expanded === true }}
      onPress={props.onPress}
      hoverStyle={canHover ? { backgroundColor: c().selectedSoft } : undefined}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        ...row,
        justifyContent: "center",
        gap: space[4],
        minHeight: touchScreen ? control.touch : space[40],
        paddingHorizontal: space[12],
        borderTopWidth: border.hair,
        borderColor: c().border,
        cursor: "pointer",
      }}
    >
      <Label variant="caption" tone="muted" lines={1}>
        {props.label}
      </Label>
      <Icon
        name={props.expanded === true ? "arrowUp" : "down"}
        size={icon.sm}
        tone="muted"
      />
    </View>
  );
}

/**
 * Compact Magpie-style hairline-separated library list row:
 * - Left clickable area selects the item (24px glyph or batch checkbox, title + optional inline
 *   tag, single-line muted subtitle such as command/URL or skill description).
 * - Right sibling area shows ONLY active runtime icons (opening one on-demand share popover on
 *   click), optional diff pill (`• Codex 中不同`), optional urgent badge, and narrow chevron.
 */
export function LibraryListRow(props: {
  id: string;
  title: string;
  titleTone?: "ink" | "muted";
  monoTitle?: boolean;
  titleBadge?: JSX.Element | undefined;
  subtitle: string;
  monoSubtitle?: boolean;
  /** Optional secondary faint metadata line (e.g. skill source/shared path under description). */
  meta?: string | undefined;
  glyph: "terminal" | "globe" | "book";
  diffBadge?: JSX.Element | undefined;
  trailing?: JSX.Element | undefined;
  agents: readonly ChipAgent[];
  activeAgents: readonly ChipAgent[];
  shareOpen: boolean;
  shareStateOf: (agent: ChipAgent) => ShareTargetState;
  shareDisabled?: boolean | undefined;
  shareTriggerTestID?: string | undefined;
  shareOptionTestID?: ((agentId: string) => string) | undefined;
  onShareOpenChange: (open: boolean) => void;
  onShareToggle: (agent: ChipAgent, next: boolean) => void;
  onShareLocked?:
    | ((agent: ChipAgent, kind: "native" | "shared" | "diff") => void)
    | undefined;
  picking?: { checked: boolean; onToggle: () => void } | undefined;
  selected: boolean;
  last?: boolean | undefined;
  narrow: boolean;
  roving?: ReturnType<typeof createRovingFocus> | undefined;
  testID?: string | undefined;
  onSelect: () => void;
}): JSX.Element {
  const c = colors();

  const onRowPress = (): void => {
    if (props.picking) {
      props.picking.onToggle();
      return;
    }
    props.roving?.focusId(props.id);
    props.onSelect();
  };

  return (
    <View
      style={{
        ...row,
        alignItems: "center",
        minHeight: touchScreen ? control.touch : space[48],
        borderBottomWidth: props.last === true ? 0 : border.hair,
        borderColor: c().border,
        backgroundColor: props.selected ? c().selected : undefined,
      }}
    >
      <View
        testID={props.testID}
        ref={(node) => props.roving?.register(props.id, node)}
        focusable={props.roving ? props.roving.isTabStop(props.id) : true}
        role="button"
        accessibilityLabel={props.title}
        accessibilityState={{ selected: props.selected }}
        onPress={onRowPress}
        hoverStyle={
          canHover
            ? {
                backgroundColor: props.selected
                  ? c().selected
                  : c().selectedSoft,
              }
            : undefined
        }
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          ...row,
          flex: 1,
          minWidth: 0,
          gap: space[8],
          paddingLeft: space[12],
          paddingRight: space[8],
          paddingVertical: space[8],
          cursor: "pointer",
        }}
      >
        <If
          when={props.picking}
          else={<LibraryGlyph kind={props.glyph} size="sm" />}
        >
          {(picking) => (
            <CheckControl
              label={props.title}
              checked={picking().checked}
              size={touchScreen ? control.md : space[24]}
              onChange={() => {
                picking().onToggle();
              }}
            />
          )}
        </If>
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <View style={{ ...row, gap: space[4], minWidth: 0 }}>
            <Label
              variant="small"
              mono={props.monoTitle}
              weight={props.selected ? weight.strong : weight.medium}
              tone={props.titleTone ?? "ink"}
              lines={1}
              style={{ flexShrink: 1, minWidth: 0 }}
            >
              {props.title}
            </Label>
            {props.titleBadge}
          </View>
          <If when={props.subtitle !== ""}>
            <Label
              variant="caption"
              mono={props.monoSubtitle}
              tone="muted"
              lines={1}
            >
              {props.subtitle}
            </Label>
          </If>
          <If when={props.meta !== undefined && props.meta !== ""}>
            <Label variant="caption" tone="faint" lines={1}>
              {props.meta ?? ""}
            </Label>
          </If>
          <If
            when={props.diffBadge !== undefined || props.trailing !== undefined}
          >
            <View
              style={{
                ...row,
                flexWrap: "wrap",
                gap: space[4],
                paddingTop: space[2],
                minWidth: 0,
              }}
            >
              {props.diffBadge}
              {props.trailing}
            </View>
          </If>
        </View>
      </View>

      <If
        when={
          (!props.picking && props.agents.length > 0) ||
          (props.narrow && !props.picking)
        }
      >
        <View
          style={{
            ...row,
            gap: space[4],
            paddingRight: space[12],
            flexShrink: 0,
            alignItems: "center",
          }}
        >
          <If when={!props.picking && props.agents.length > 0}>
            <RowShareControl
              agents={props.agents}
              activeAgents={props.activeAgents}
              open={props.shareOpen}
              disabled={props.shareDisabled}
              triggerTestID={props.shareTriggerTestID}
              optionTestID={props.shareOptionTestID}
              stateOf={props.shareStateOf}
              onOpenChange={props.onShareOpenChange}
              onToggle={props.onShareToggle}
              onLocked={props.onShareLocked}
            />
          </If>
          <If when={props.narrow && !props.picking}>
            <Icon name="right" size={icon.sm} tone="faint" />
          </If>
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
        ...(props.stack === true
          ? { flexDirection: "column", alignItems: "stretch", gap: space[8] }
          : { ...row, alignItems: "flex-start", gap: space[16] }),
        paddingHorizontal: space[16],
        paddingVertical: space[12],
      }}
    >
      <View
        style={
          props.stack === true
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
          opacity:
            props.disabled === true && !props.checked ? opacity.disabled : 1,
        }}
      >
        <TargetFace id={props.faceId} size={avatar.md} />
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
          <Label
            weight={weight.medium}
            tone={props.disabled === true && !props.checked ? "muted" : "ink"}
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
