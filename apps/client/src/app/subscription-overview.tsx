import {
  subscriptionIsStale,
  subscriptionBrand,
  type SubscriptionReading,
  type SubscriptionWindow,
} from "@yuki/client-contracts";
import { Image, signal, View, type ViewStyle, type JSX } from "nsh";
import { canHover, touchSlop } from "../ui/pointer";
import { logoSource } from "../components/model-logos";
import { runtimeLogo } from "../components/runtime-logos";
import { subscriptionLogos } from "../components/subscription-logos.gen";
import { uiText } from "../i18n";
import { localTime, percentText } from "../pages/settings/quota";
import {
  Button,
  hint,
  Label,
  Meter,
  colors,
  Compact,
  focusRing,
  grow,
  Icon,
  row,
  SmoothScroll,
  curve,
  hoverFade,
  motion,
  pressFade,
  StatusDot,
  border,
  control,
  icon,
  space,
  weight,
} from "../ui";
import { createDismissable, createPressable } from "../ui/behaviors";
import {
  poolName,
  readingProblem,
  subscriptionDisplayName,
  subscriptionNames,
  windowName,
  windowUsedRatio,
  type SubscriptionHostEntry,
  type SubscriptionSummary,
} from "./subscription-machines";

const valueWidth = 56;
const resetWidth = 104;

const overviewMaxHeight = 360;
const unknown = "--";

function percentage(ratio: number | undefined): string {
  return ratio === undefined ? unknown : percentText(ratio * 100);
}

export function overviewMotion(reduced: boolean): {
  style: ViewStyle;
  starting?: ViewStyle;
  ending?: ViewStyle;
} {
  if (reduced) {
    return { style: {}, starting: undefined, ending: undefined };
  }
  const away: ViewStyle = {
    opacity: 0,
    transform: [{ translateY: space[4] }, { scale: motion.menuScale }],
  };
  return {
    style: {
      transformOrigin: "bottom left",
      transitionProperty: "opacity, transform",
      transitionDuration: motion.menuIn,
      transitionTimingFunction: curve(motion.open),
    } satisfies ViewStyle,
    starting: away,
    ending: {
      ...away,
      transitionDuration: motion.menuOut,
      transitionTimingFunction: curve(motion.close),
    } satisfies ViewStyle,
  };
}

function hostEmptyText(entry: SubscriptionHostEntry): string {
  if (!entry.online) {
    return uiText(entry.pending ? "machinePending" : "subOffline");
  }
  const readings = entry.subscription?.readings ?? [];
  const firstProblem = readings.find(
    (r) => r.status === "error" || r.status === "unavailable",
  );
  return firstProblem ? readingProblem(firstProblem) : uiText("subNoData");
}

function Mark(props: { reading: SubscriptionReading }): JSX.Element {
  const c = colors();
  // Older hosts only sent the display label, optionally followed by an account number.
  const brand = (): string | undefined =>
    props.reading.brandId ??
    subscriptionBrand(props.reading.profileLabel?.split(" · ")[0] ?? "");
  const mark = (): ReturnType<typeof runtimeLogo> => {
    const source = props.reading.source;
    return source === "magpie"
      ? subscriptionLogos.get(brand() ?? "")
      : runtimeLogo(source, subscriptionNames[source]);
  };
  return (
    <If
      when={mark()}
      else={
        <Icon
          name="plugins"
          size={icon.md}
          testID="subscription-logo-generic"
        />
      }
    >
      {(logo) => (
        <Image
          testID={`subscription-logo-${props.reading.source === "magpie" ? brand() : props.reading.source}`}
          fadeDuration={0}
          src={logoSource(logo(), c().ink)}
          style={{ width: icon.md, height: icon.md }}
        />
      )}
    </If>
  );
}

function SegmentBody(props: {
  data: SubscriptionSummary;
  compact: boolean;
  phone: boolean;
}): JSX.Element {
  const data = (): SubscriptionSummary => props.data;
  const caption = (): string =>
    [data().reading.profileLabel, data().label].filter(Boolean).join(" · ");
  return (
    <>
      <Mark reading={data().reading} />
      <View
        style={{
          flexDirection: props.phone ? "column" : "row",
          alignItems: "center",
          gap: props.phone ? 0 : space[8],
        }}
      >
        <If when={caption()}>
          <Label
            variant="caption"
            lines={1}
            tone="mutedInk"
            style={{ maxWidth: props.phone ? resetWidth : resetWidth * 2 }}
          >
            {caption()}
          </Label>
        </If>
        <If when={!props.compact}>
          <View style={{ width: space[40] }}>
            <Meter
              linear
              value={data().peak}
              max={1}
              tone={data().peak === 1 ? "warningInk" : "mutedInk"}
            />
          </View>
        </If>
        <Label variant="small" weight={weight.medium} tone="ink">
          {percentage(data().peak)}
        </Label>
      </View>
    </>
  );
}

export function SegmentGhost(props: {
  data: SubscriptionSummary;
  compact: boolean;
  phone: boolean;
}): JSX.Element {
  return (
    <View
      style={{
        ...row,
        flexShrink: 0,
        height: props.phone ? control.touch : control.md,
        gap: space[4],
        paddingHorizontal: props.compact ? space[4] : space[12],
      }}
    >
      <SegmentBody
        data={props.data}
        compact={props.compact}
        phone={props.phone}
      />
    </View>
  );
}

export function Segment(props: {
  data: SubscriptionSummary;
  now: number;
  compact: boolean;
  phone: boolean;
  open: () => void;
}): JSX.Element {
  const c = colors();
  const data = (): SubscriptionSummary => props.data;
  const title = (): string =>
    [
      subscriptionDisplayName(data().reading),
      data().label,
      percentage(data().peak),
      subscriptionIsStale(data().reading, props.now) ? uiText("subStale") : "",
      data().reading.status === "ok" ? "" : readingProblem(data().reading),
    ]
      .filter(Boolean)
      .join(" · ");
  const press = createPressable({
    label: title,
    onPress: props.open,
    focusRingKind: "inset",
    hoverBackground: () => c().selected,
  });
  return (
    <View
      role="button"
      accessibilityLabel={title()}
      hitSlop={touchSlop(control.md)}
      onMouseEnter={press.onMouseEnter}
      onMouseLeave={press.onMouseLeave}
      onPress={press.press}
      focusVisibleStyle={press.focusVisibleStyle()}
      hoverStyle={{ backgroundColor: c().selected }}
      style={{
        ...row,
        flexShrink: 0,
        height: props.phone ? control.touch : control.md,
        gap: space[4],
        paddingHorizontal: props.compact ? space[4] : space[12],
        cursor: "pointer",
      }}
    >
      <SegmentBody data={data()} compact={props.compact} phone={props.phone} />
    </View>
  );
}

function OverviewHostCard(props: {
  entry: SubscriptionHostEntry;
  current: boolean;
  first: boolean;
  onSelect: (machineId: string) => void;
}): JSX.Element {
  const c = colors();
  const entry = (): SubscriptionHostEntry => props.entry;
  const selectable = (): boolean => entry().summaries.length > 0;
  const statusLabel = (): string => {
    if (entry().online) {
      return uiText("machineOnline");
    }
    return uiText(entry().pending ? "machinePending" : "machineOffline");
  };
  const statusColor = (): string => {
    if (entry().online) {
      return c().green;
    }
    return entry().pending ? c().blue : c().faint;
  };
  const body = (): JSX.Element => (
    <>
      <View style={{ ...row, gap: space[8] }}>
        <StatusDot color={statusColor()} running={entry().pending} />
        <Label
          variant="small"
          weight={props.current ? weight.strong : weight.medium}
          lines={1}
          style={grow}
        >
          {entry().machine.name}
        </Label>
        <Label variant="caption" tone={entry().online ? "muted" : "faint"}>
          {statusLabel()}
        </Label>
        <If when={props.current}>
          <Icon name="check" size={icon.sm} tone="ink" />
        </If>
      </View>
      <If
        when={entry().summaries.length > 0}
        else={
          <Label
            variant="caption"
            tone="muted"
            style={{ paddingLeft: space[16] }}
          >
            {hostEmptyText(entry())}
          </Label>
        }
      >
        <View style={{ gap: space[4], paddingLeft: space[16] }}>
          <Each of={entry().summaries} key={(item) => item.key}>
            {(item) => (
              <View style={{ ...row, gap: space[8], minHeight: control.sm }}>
                <Mark reading={item().reading} />
                <Label variant="caption" tone="mutedInk" lines={1} style={grow}>
                  {[subscriptionDisplayName(item().reading), item().label]
                    .filter(Boolean)
                    .join(" · ")}
                </Label>
                <View style={{ width: space[48] }}>
                  <Meter
                    linear
                    value={item().peak}
                    max={1}
                    tone={item().peak === 1 ? "warningInk" : "mutedInk"}
                  />
                </View>
                <Label
                  variant="caption"
                  weight={weight.medium}
                  tone={item().peak === 1 ? "warningInk" : "ink"}
                  mono
                  style={{ width: space[40], textAlign: "right" }}
                >
                  {percentage(item().peak)}
                </Label>
              </View>
            )}
          </Each>
        </View>
      </If>
    </>
  );
  const frameStyle = (): ViewStyle => ({
    paddingHorizontal: space[12],
    paddingVertical: space[8],
    gap: space[4],
    borderTopWidth: props.first ? 0 : border.hair,
    borderColor: c().border,
  });
  return (
    <If
      when={selectable()}
      else={
        <View
          testID={`subscription-overview-host-${entry().machine.id}`}
          style={frameStyle()}
        >
          {body()}
        </View>
      }
    >
      <View
        testID={`subscription-overview-host-${entry().machine.id}`}
        role="button"
        accessibilityLabel={[
          uiText("subSwitchHost", { name: entry().machine.name }),
          statusLabel(),
        ].join(" · ")}
        accessibilityState={{ selected: props.current }}
        onPress={() => {
          props.onSelect(entry().machine.id);
        }}
        hoverStyle={
          canHover ? { backgroundColor: c().selectedSoft } : undefined
        }
        activeStyle={pressFade({ backgroundColor: c().selected })}
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          ...frameStyle(),
          cursor: "pointer",
          ...hoverFade(),
        }}
      >
        {body()}
      </View>
    </If>
  );
}

export function AllHostsOverview(props: {
  entries: SubscriptionHostEntry[];
  currentMachineId: string | undefined;
  onSelect: (machineId: string) => void;
  onClose: () => void;
}): JSX.Element {
  const c = colors();
  createDismissable({ onDismiss: props.onClose });
  const onlineCount = (): number =>
    props.entries.filter((entry) => entry.online).length;
  return (
    <Compact>
      <View testID="subscription-overview">
        <View
          style={{
            ...row,
            gap: space[8],
            minHeight: control.lg,
            paddingLeft: space[12],
            paddingRight: canHover ? space[12] : space[4],
            borderBottomWidth: border.hair,
            borderColor: c().border,
            backgroundColor: c().surface,
          }}
        >
          <Label variant="small" weight={weight.strong} lines={1} style={grow}>
            {uiText("subOverviewTitle")}
          </Label>
          <Label variant="caption" tone="muted" mono>
            {uiText("machinesOnlineCount", { count: onlineCount() })}
          </Label>
          <If when={!canHover}>
            <Button
              label={uiText("close")}
              icon="close"
              iconOnly
              tone="ghost"
              size={control.sm}
              labelTone="muted"
              exit
              onPress={props.onClose}
            />
          </If>
        </View>
        <SmoothScroll
          style={{ maxHeight: overviewMaxHeight }}
          scrollbar={false}
        >
          <Each of={props.entries} key={(entry) => entry.machine.id}>
            {(entry, index) => (
              <OverviewHostCard
                entry={entry()}
                current={entry().machine.id === props.currentMachineId}
                first={index() === 0}
                onSelect={props.onSelect}
              />
            )}
          </Each>
        </SmoothScroll>
      </View>
    </Compact>
  );
}

function shortReset(at: number, now: number): string {
  const date = new Date(at);
  const day =
    date.toDateString() === new Date(now).toDateString()
      ? uiText("usageToday")
      : [date.getMonth() + 1, date.getDate()].join("/");
  return `${day} ${[date.getHours(), date.getMinutes()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":")}`;
}

function formatTime(timestamp: number): string {
  return localTime(new Date(timestamp).toISOString());
}

function WindowRow(props: {
  label: string;
  window: SubscriptionWindow;
  now: number;
}): JSX.Element {
  const c = colors();
  const expanded = signal(false);
  const used = (): number | undefined =>
    windowUsedRatio(props.window, props.now);
  const at = (): number | undefined => props.window.resetsAt;
  const reset = (): string => {
    const time = at();
    if (time === undefined) {
      return unknown;
    }
    return time <= props.now
      ? uiText("subExpired")
      : shortReset(time, props.now);
  };
  const full = (): string => {
    const time = at();
    return time === undefined
      ? ""
      : uiText("subReset", { time: formatTime(time) });
  };
  return (
    <View
      role={at() === undefined ? undefined : "button"}
      accessibilityLabel={[props.label, percentage(used()), reset(), full()]
        .filter(Boolean)
        .join(" · ")}
      accessibilityState={{ expanded: expanded() }}
      tooltip={hint(full(), c)}
      onPress={
        at() === undefined
          ? undefined
          : (): void => {
              expanded.set(!expanded());
            }
      }
      focusVisibleStyle={focusRing(c(), "inset")}
      hoverStyle={
        at() === undefined ? undefined : { backgroundColor: c().selectedSoft }
      }
      style={{ cursor: at() === undefined ? "default" : "pointer" }}
    >
      <View style={{ ...row, gap: space[4], minHeight: control.lg }}>
        <Label variant="caption" tone="mutedInk" style={{ width: space[64] }}>
          {props.label}
        </Label>
        <View style={grow}>
          <If when={used() !== undefined}>
            <Meter
              linear
              value={used() ?? 0}
              max={1}
              tone={used() === 1 ? "warningInk" : "chartInput"}
            />
          </If>
        </View>
        <Label
          variant="small"
          weight={weight.medium}
          style={{ width: valueWidth, textAlign: "right" }}
        >
          {percentage(used())}
        </Label>
        <Label
          variant="caption"
          tone="mutedInk"
          style={{ width: resetWidth, textAlign: "right" }}
        >
          {reset()}
        </Label>
      </View>
      <If when={expanded() && full()}>
        <Label
          variant="caption"
          tone="mutedInk"
          style={{ textAlign: "right", paddingBottom: space[4] }}
        >
          {full()}
        </Label>
      </If>
    </View>
  );
}

export function Details(props: {
  reading: SubscriptionReading;
  now: number;
}): JSX.Element {
  const c = colors();
  const reading = (): SubscriptionReading => props.reading;
  const sample = (): string => {
    const time = reading().sampledAt;
    return time === undefined || time === 0
      ? ""
      : uiText("subSample", { time: formatTime(time) });
  };
  const stamp = (): string =>
    [
      reading().viaMagpie === true ? "Magpie" : "",
      reading().pools.length > 0 &&
      (subscriptionIsStale(reading(), props.now) ||
        reading().status === "error")
        ? uiText("subStale")
        : "",
      sample(),
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <View
      style={{
        padding: space[16],
        gap: space[8],
      }}
    >
      <View style={{ ...row, gap: space[8] }}>
        <Mark reading={reading()} />
        <Label weight={weight.strong} style={grow}>
          {subscriptionDisplayName(reading())}
        </Label>
        <If when={reading().pools.length > 0}>
          <Label
            variant="caption"
            tone="muted"
            style={{ width: valueWidth, textAlign: "right" }}
          >
            {uiText("subUsed")}
          </Label>
          <Label
            variant="caption"
            tone="muted"
            style={{ width: resetWidth, textAlign: "right" }}
          >
            {uiText("subResets")}
          </Label>
        </If>
      </View>
      <If when={reading().status !== "ok" || reading().pools.length === 0}>
        <Label variant="small" tone="mutedInk">
          {readingProblem(reading())}
        </Label>
      </If>
      <Each of={reading().pools} key={(pool) => pool.id}>
        {(pool) => (
          <View
            style={{
              borderTopWidth: border.hair,
              borderColor: c().border,
              paddingTop: space[8],
            }}
          >
            <If when={poolName(pool())}>
              <Label variant="small" weight={weight.medium}>
                {poolName(pool())}
              </Label>
            </If>
            <If when={pool().windows.length === 0}>
              <Label variant="small" tone="muted">
                {uiText("subNoData")}
              </Label>
            </If>
            <Each of={pool().windows} key={(w) => w.id}>
              {(w) => (
                <WindowRow
                  window={w()}
                  now={props.now}
                  label={windowName(reading().source, pool(), w())}
                />
              )}
            </Each>
          </View>
        )}
      </Each>
      <If when={stamp()}>
        <Label variant="caption" tone="muted">
          {stamp()}
        </Label>
      </If>
    </View>
  );
}
