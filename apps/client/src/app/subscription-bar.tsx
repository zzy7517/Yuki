import {
  SUBSCRIPTION_STANDS_MS,
  subscriptionIsStale,
  type MachineView,
  type SubscriptionMachine,
  type SubscriptionReading,
  type SubscriptionSource,
  type SubscriptionWindow,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  Image,
  reduceMotion,
  Scroll,
  signal,
  untracked,
  View,
  windowSize,
  type ViewStyle,
  type JSX,
} from "nsh";
import { HoverCard } from "nsh/base";

import { canHover, touchSlop } from "../ui/pointer";
import { logoSource } from "../components/model-logos";

import { runtimeLogo } from "../components/runtime-logos";

import { showToast } from "../components/toast";

import { uiText, useText } from "../i18n";
import { holdHostWhile } from "../pages/settings/host-switch";
import { localTime, percentText } from "../pages/settings/quota";
import { follow, useHost } from "../services/host";
import {
  Button,
  hint,
  Label,
  Meter,
  Modal,
  SettingGroup,
  SettingRow,
  ToggleSwitch,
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
  passing,
  pressFade,
  dotSize,
  StatusDot,
  border,
  control,
  icon,
  radius,
  shadow,
  space,
  weight,
} from "../ui";
import { createDismissable, createPressable } from "../ui/behaviors";
import {
  nextCarouselMachineId,
  orderSubscriptionHosts,
  poolName,
  readingKey,
  readingProblem,
  resolvePreferredSubscriptionMachine,
  subscriptionDisplayName,
  subscriptionNames,
  windowName,
  windowUsedRatio,
  type SubscriptionHostEntry,
  type SubscriptionSummary,
} from "./subscription-machines";

const timeoutMs = 40_000;
const carouselIntervalMs = 30_000;
const fullWidth = 880;
const valueWidth = 56;
const resetWidth = 104;
const overviewWidth = 360;
const overviewMaxHeight = 360;
const unknown = "--";

function percentage(ratio: number | undefined): string {
  return ratio === undefined ? unknown : percentText(ratio * 100);
}

function overviewMotion(reduced: boolean) {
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

function Mark(props: { source: SubscriptionSource }): JSX.Element {
  const c = colors();
  return (
    <Image
      fadeDuration={0}
      src={logoSource(
        runtimeLogo(props.source, subscriptionNames[props.source])!,
        c().ink,
      )}
      style={{ width: icon.md, height: icon.md }}
    />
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
      <Mark source={data().reading.source} />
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

function SegmentGhost(props: {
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

function Segment(props: {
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
  const statusLabel = (): string =>
    entry().online
      ? uiText("machineOnline")
      : entry().pending
        ? uiText("machinePending")
        : uiText("machineOffline");
  const statusColor = (): string =>
    entry().online ? c().green : entry().pending ? c().blue : c().faint;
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
                <Mark source={item().reading.source} />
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

function AllHostsOverview(props: {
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
  const full = (): string =>
    at() === undefined
      ? ""
      : uiText("subReset", { time: localTime(new Date(at()!).toISOString()) });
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

function Details(props: {
  reading: SubscriptionReading;
  now: number;
}): JSX.Element {
  const c = colors();
  const reading = (): SubscriptionReading => props.reading;
  const sample = (): number | undefined => reading().sampledAt;
  const stamp = (): string =>
    [
      reading().viaMagpie === true ? "Magpie" : "",
      reading().pools.length > 0 &&
      (subscriptionIsStale(reading(), props.now) ||
        reading().status === "error")
        ? uiText("subStale")
        : "",
      Boolean(sample())
        ? uiText("subSample", {
            time: localTime(new Date(sample()!).toISOString()),
          })
        : "",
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
        <Mark source={reading().source} />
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
      <If when={reading().status !== "ok" || !reading().pools.length}>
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
            <If when={!pool().windows.length}>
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

type SubscriptionTarget = {
  source: SubscriptionSource;
  profileId?: string;
  key: string;
};

export function SubscriptionBar(props: {
  taskId?: string | null | undefined;
  conversationId?: string | null | undefined;
  projectId?: string | null | undefined;
  phone: boolean;
  hidden: boolean;
  /** Whether the host exposes subscription quota polling; defaults to true for standalone fixtures. */
  subscriptionEnabled?: boolean;
  /** Open Settings from the leading icon-only button on desktop/tablet. */
  onSettings?: () => void;
  /** Whether the Settings workspace is currently open. */
  settingsSelected?: boolean;
  /** Whether an update is waiting behind Settings. */
  settingsUpdateAvailable?: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const text = useText();
  const subscriptionEnabled = (): boolean =>
    props.subscriptionEnabled !== false;
  const hasSettings = (): boolean => Boolean(props.onSettings) && !props.phone;
  follow(() => (subscriptionEnabled() ? "subscription" : undefined));

  const now = signal(Date.now());
  const barHovered = signal(false);
  const overviewOpen = signal(false);
  const displayedMachineId = signal<string | undefined>();
  const selected = signal<SubscriptionTarget | null>(null);
  const busy = signal<string[]>([]);
  const failed = signal<string | null>(null);
  const stripMotion = passing();
  const leavingMotion = passing();
  const leaving = signal<SubscriptionSummary[] | null>(null);

  const hostOpen = (): boolean => host.state().status === "open";
  const allHosts = computed(() =>
    subscriptionEnabled()
      ? orderSubscriptionHosts(
          host.list<MachineView>("machines"),
          host.list<SubscriptionMachine>("subscription"),
          hostOpen(),
          now(),
        )
      : [],
  );
  const carouselHosts = computed(() =>
    allHosts().filter((entry) => entry.summaries.length > 0),
  );
  const hasMultipleCarouselHosts = computed(() => carouselHosts().length >= 2);
  const eligibleIds = computed(
    () => new Set(carouselHosts().map((entry) => entry.machine.id)),
  );
  const preferredMachineId = computed(() =>
    resolvePreferredSubscriptionMachine({
      taskId: props.taskId,
      conversationId: props.conversationId,
      projectId: props.projectId,
      primaryId: host.primaryId(),
      tasks: host.tasks(),
      conversations: host.conversations(),
      projects: host.projects(),
      agents: host.agents(),
      machines: host.list<MachineView>("machines"),
      eligibleMachineIds: eligibleIds(),
      hostOpen: hostOpen(),
    }),
  );

  const displayedEntry = computed(() => {
    const id = displayedMachineId();
    return id !== undefined && id !== ""
      ? carouselHosts().find((entry) => entry.machine.id === id)
      : undefined;
  });
  const machine = (): MachineView | undefined => displayedEntry()?.machine;
  const online = (): boolean => displayedEntry()?.online ?? false;
  const visible = (): SubscriptionSummary[] =>
    displayedEntry()?.summaries ?? [];
  const detail = computed(() => {
    const sel = selected();
    return sel
      ? visible().find((item) => item.key === sel.key)?.reading
      : undefined;
  });

  // Track per-machine generation counters so late forced-refresh errors never bleed across
  // host switches or post-login invalidations.
  const generations = new Map<string, number>();
  const generationOf = (machineId: string): number =>
    generations.get(machineId) ?? 0;
  const bumpGeneration = (machineId: string): void => {
    generations.set(machineId, generationOf(machineId) + 1);
  };

  let lastPreferred: string | undefined;
  let alignedPreferred = false;
  let manualChoice = false;
  let previousDisplayedId: string | undefined;
  let transitionRun = 0;

  function switchDisplayed(
    nextId: string | undefined,
    animate: boolean,
    direction: 1 | -1 = 1,
  ): void {
    const prevId = untracked(displayedMachineId);
    if (nextId === prevId) {
      return;
    }
    const shouldAnimate =
      animate &&
      nextId !== undefined &&
      nextId !== "" &&
      prevId !== undefined &&
      prevId !== "" &&
      !reduceMotion();
    const prevSummaries = shouldAnimate ? untracked(visible) : [];
    const run = ++transitionRun;
    displayedMachineId.set(nextId);
    if (shouldAnimate) {
      if (prevSummaries.length > 0) {
        leaving.set(prevSummaries);
        void leavingMotion
          .play(
            {
              keyframes: {
                opacity: [1, 0],
                translateY: [0, -direction * motion.carousel.shift],
              },
              duration: motion.carousel.exit,
              easing: motion.close,
            },
            true,
          )
          .then(() => {
            if (run === transitionRun) {
              leaving.set(null);
            }
          });
      } else {
        leaving.set(null);
      }
      void stripMotion.play(
        {
          keyframes: {
            opacity: [0, 1],
            translateY: [direction * motion.carousel.shift, 0],
          },
          duration: motion.carousel.enter,
          easing: motion.open,
        },
        true,
      );
    } else {
      leaving.set(null);
    }
  }

  effect(() => {
    const eligible = carouselHosts();
    const ids = eligible.map((entry) => entry.machine.id);
    const preferred = preferredMachineId();
    if (preferred !== lastPreferred) {
      lastPreferred = preferred;
      alignedPreferred = false;
      manualChoice = false;
    }
    if (ids.length === 0) {
      switchDisplayed(undefined, false);
      return;
    }
    const currentId = untracked(displayedMachineId);
    if (
      !alignedPreferred &&
      !manualChoice &&
      preferred !== undefined &&
      preferred !== "" &&
      ids.includes(preferred)
    ) {
      alignedPreferred = true;
      switchDisplayed(preferred, false);
      return;
    }
    if (
      currentId === undefined ||
      currentId === "" ||
      !ids.includes(currentId)
    ) {
      const primary = host.primaryId();
      const fallback =
        preferred !== undefined && preferred !== "" && ids.includes(preferred)
          ? preferred
          : primary !== undefined && primary !== "" && ids.includes(primary)
            ? primary
            : ids[0];
      if (fallback === preferred) {
        alignedPreferred = true;
      }
      switchDisplayed(fallback, false);
    }
  });

  effect(() => {
    const id = displayedMachineId();
    if (id === previousDisplayedId) {
      return;
    }
    if (previousDisplayedId !== undefined && previousDisplayedId !== "") {
      bumpGeneration(previousDisplayedId);
    }
    previousDisplayedId = id;
    selected.set(null);
    busy.set([]);
    failed.set(null);
  });

  effect(() => {
    if (selected() && !detail()) {
      selected.set(null);
    }
  });

  effect(() => {
    if (props.hidden || carouselHosts().length === 0) {
      overviewOpen.set(false);
    }
    if (props.hidden || carouselHosts().length === 0 || reduceMotion()) {
      if (untracked(leaving) !== null) {
        ++transitionRun;
        leaving.set(null);
      }
    }
  });

  const compact = (): boolean => windowSize().width < fullWidth;
  const tick = setInterval(() => {
    now.set(Date.now());
  }, 30_000);
  cleanup(() => {
    clearInterval(tick);
  });

  async function refreshMachine(machineId: string): Promise<void> {
    const machineRow = host
      .list<MachineView>("machines")
      .find((m) => m.id === machineId);
    if (!hostOpen() || machineRow?.status !== "online") {
      return;
    }
    const request = generationOf(machineId);
    try {
      await host.call(
        "subscription",
        "refresh",
        { machineId, force: false },
        { timeoutMs },
      );
      if (request !== generationOf(machineId)) {
        return;
      }
      if (untracked(displayedMachineId) === machineId) {
        failed.set(null);
      }
      now.set(Date.now());
    } catch {
      // A transport failure doesn't replace any of the host's samples.
    }
  }

  async function refreshSource(target: SubscriptionTarget): Promise<void> {
    const machineId = displayedMachineId();
    if (
      machineId === undefined ||
      machineId === "" ||
      !online() ||
      busy().includes(target.key)
    ) {
      return;
    }
    const request = generationOf(machineId);
    const sub = displayedEntry()?.subscription;
    const before =
      target.profileId !== undefined && target.profileId !== ""
        ? sub?.profileReadings?.find(
            (r) =>
              r.source === target.source && r.profileId === target.profileId,
          )
        : sub?.readings.find((r) => r.source === target.source);
    busy.update((keys) => [...keys, target.key]);
    try {
      const result = await host.call(
        "subscription",
        "refresh",
        {
          machineId,
          source: target.source,
          ...(target.profileId !== undefined && target.profileId !== ""
            ? { profileId: target.profileId }
            : {}),
          force: true,
        },
        { timeoutMs },
      );
      if (
        request !== generationOf(machineId) ||
        untracked(displayedMachineId) !== machineId
      ) {
        return;
      }
      if (failed() === target.key) {
        failed.set(null);
      }
      now.set(Date.now());
      const after =
        target.profileId !== undefined && target.profileId !== ""
          ? result.profileReadings?.find(
              (r) =>
                r.source === target.source && r.profileId === target.profileId,
            )
          : result.readings.find((r) => r.source === target.source);
      if (
        selected()?.key === target.key &&
        before &&
        after?.readAt === before.readAt
      ) {
        showToast({ title: uiText("subCached") });
      }
    } catch {
      if (
        request === generationOf(machineId) &&
        untracked(displayedMachineId) === machineId
      ) {
        failed.set(target.key);
      }
    } finally {
      if (
        request === generationOf(machineId) &&
        untracked(displayedMachineId) === machineId
      ) {
        busy.update((keys) => keys.filter((k) => k !== target.key));
      }
    }
  }

  // Poll every online machine tracked by the host's subscription target independently of
  // carousel rotation, so rotating hosts or switching projects/chats never spams RPCs.
  const pollTargets = computed(() => {
    if (!subscriptionEnabled() || !hostOpen()) {
      return [];
    }
    const onlineIds = new Set(
      host
        .list<MachineView>("machines")
        .filter((m) => m.status === "online")
        .map((m) => m.id),
    );
    return host
      .list<SubscriptionMachine>("subscription")
      .map((m) => m.machineId)
      .filter((id) => onlineIds.has(id));
  });

  const pollers = new Map<string, ReturnType<typeof setInterval>>();
  cleanup(() => {
    for (const timer of pollers.values()) {
      clearInterval(timer);
    }
    pollers.clear();
    for (const id of generations.keys()) {
      bumpGeneration(id);
    }
  });

  effect(() => {
    const targets = new Set(pollTargets());
    for (const [id, timer] of pollers) {
      if (!targets.has(id)) {
        clearInterval(timer);
        pollers.delete(id);
      }
    }
    for (const id of targets) {
      if (pollers.has(id)) {
        continue;
      }
      untracked(() => void refreshMachine(id));
      const timer = setInterval(() => {
        void refreshMachine(id);
      }, SUBSCRIPTION_STANDS_MS);
      pollers.set(id, timer);
    }
  });

  // A completed login discards the previous account's sample on the host.
  // Request the newly idle source on whichever online machine reset it.
  const previousSubs = new Map<string, SubscriptionMachine>();
  effect(() => {
    const subs = host.list<SubscriptionMachine>("subscription");
    const onlineTargets = new Set(pollTargets());
    const seen = new Set<string>();
    for (const next of subs) {
      seen.add(next.machineId);
      const old = previousSubs.get(next.machineId);
      previousSubs.set(next.machineId, next);
      if (!old || !onlineTargets.has(next.machineId)) {
        continue;
      }
      const allNext = [...next.readings, ...(next.profileReadings ?? [])];
      const allOld = [...old.readings, ...(old.profileReadings ?? [])];
      if (
        allNext.some(
          (r) =>
            r.status === "idle" &&
            allOld.some(
              (prev) =>
                readingKey(prev) === readingKey(r) && prev.status !== "idle",
            ),
        )
      ) {
        bumpGeneration(next.machineId);
        if (untracked(displayedMachineId) === next.machineId) {
          busy.set([]);
          failed.set(null);
        }
        untracked(() => void refreshMachine(next.machineId));
      }
    }
    for (const id of previousSubs.keys()) {
      if (!seen.has(id)) {
        previousSubs.delete(id);
      }
    }
  });

  // Rotate across eligible machines every 30s; pause immediately on hover, open overview,
  // open single-source modal, hidden bar, or when fewer than 2 hosts have valid readings.
  effect(() => {
    if (
      props.hidden ||
      !hasMultipleCarouselHosts() ||
      barHovered() ||
      overviewOpen() ||
      selected() !== null
    ) {
      return;
    }
    displayedMachineId();
    const timer = setInterval(() => {
      const ids = untracked(carouselHosts).map((entry) => entry.machine.id);
      const nextId = nextCarouselMachineId(ids, untracked(displayedMachineId));
      if (nextId !== undefined && nextId !== "") {
        switchDisplayed(nextId, true, 1);
      }
    }, carouselIntervalMs);
    cleanup(() => {
      clearInterval(timer);
    });
  });

  function selectHostFromOverview(machineId: string): void {
    const ids = carouselHosts().map((entry) => entry.machine.id);
    if (!ids.includes(machineId)) {
      return;
    }
    const prevIdx = ids.indexOf(displayedMachineId() ?? "");
    const nextIdx = ids.indexOf(machineId);
    const direction: 1 | -1 = prevIdx >= 0 && nextIdx < prevIdx ? -1 : 1;
    manualChoice = true;
    switchDisplayed(machineId, true, direction);
    overviewOpen.set(false);
  }

  const status = (targetKey: string): string => {
    if (!online()) {
      return uiText("subOffline");
    }
    if (failed() === targetKey) {
      return uiText("subFailed");
    }
    return uiText("subUsed");
  };

  const rise = () => overviewMotion(reduceMotion());
  const showBar = (): boolean =>
    !props.hidden && (visible().length > 0 || hasSettings());
  const settingsTitle = () => text("settings");
  const settingsAccessibilityLabel = (): string =>
    props.settingsUpdateAvailable === true
      ? `${settingsTitle()}, ${uiText("updateAvailable")}`
      : settingsTitle();

  return (
    <>
      <If when={showBar()}>
        <View
          testID="subscription-bar"
          onMouseEnter={() => {
            barHovered.set(true);
          }}
          onMouseLeave={() => {
            barHovered.set(false);
          }}
          style={{
            ...row,
            height: props.phone ? control.touch : control.lg,
            flexShrink: 0,
            paddingHorizontal: space[8],
            gap: space[4],
            borderTopWidth: border.hair,
            borderColor: c().border,
            backgroundColor: c().canvas,
          }}
        >
          <If when={hasSettings()}>
            <View
              testID="subscription-bar-settings"
              style={{ position: "relative", flexShrink: 0 }}
            >
              <Button
                label={settingsTitle()}
                accessibilityLabel={settingsAccessibilityLabel()}
                tooltip={settingsTitle()}
                icon="settings"
                iconOnly
                iconSize={icon.md}
                iconTestID="subscription-bar-settings-icon"
                tone="ghost"
                size={control.sm}
                selected={props.settingsSelected}
                labelTone={props.settingsSelected === true ? "ink" : "muted"}
                hoverTone="ink"
                focusRingKind="inset"
                onPress={() => {
                  overviewOpen.set(false);
                  props.onSettings?.();
                }}
              />
              <If when={props.settingsUpdateAvailable}>
                <View
                  testID="subscription-bar-settings-dot"
                  style={{
                    position: "absolute",
                    top: 0,
                    right: 0,
                    width: dotSize,
                    height: dotSize,
                    borderRadius: radius.pill,
                    backgroundColor:
                      props.settingsSelected === true
                        ? c().selected
                        : c().canvas,
                    alignItems: "center",
                    justifyContent: "center",
                    pointerEvents: "none",
                  }}
                >
                  <StatusDot color={c().warning} />
                </View>
              </If>
            </View>
          </If>
          <If when={visible().length > 0}>
            <If when={!online()}>
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ flexShrink: 0 }}
              >
                {uiText("subOffline")}
              </Label>
            </If>
            <HoverCard
              open={overviewOpen() && selected() === null}
              placement="top"
              align="start"
              offset={space[4]}
              openDelay={motion.menuIn}
              closeDelay={motion.menuIn}
              margin={space[8]}
              style={{ flexShrink: 1, minWidth: 0 }}
              popupStyle={{
                width: Math.min(overviewWidth, windowSize().width - space[16]),
                borderWidth: border.hair,
                borderColor: c().border,
                borderRadius: radius.lg,
                backgroundColor: c().canvas,
                overflow: "hidden",
                boxShadow: shadow().popover,
                ...rise().style,
              }}
              popupStartingStyle={rise().starting}
              popupEndingStyle={rise().ending}
              onOpenChange={(event) => {
                if (event.reason === "triggerPress") {
                  return;
                }
                if (event.open && selected() !== null) {
                  return;
                }
                overviewOpen.set(event.open);
              }}
              trigger={
                <Scroll
                  testID="subscription-bar-segments"
                  horizontal
                  scrollbar={false}
                  style={{
                    flexShrink: 1,
                    minWidth: 0,
                    height: props.phone ? control.touch : control.md,
                    overflow: "hidden",
                  }}
                >
                  <View style={{ position: "relative" }}>
                    <View style={{ ...row, ...stripMotion.style() }}>
                      <Each of={visible()} key={(item) => item.key}>
                        {(r) => (
                          <Segment
                            data={r()}
                            compact={compact()}
                            phone={props.phone}
                            now={now()}
                            open={() => {
                              overviewOpen.set(false);
                              selected.set({
                                source: r().reading.source,
                                ...((r().reading.profileId ?? "") !== ""
                                  ? { profileId: r().reading.profileId }
                                  : {}),
                                key: r().key,
                              });
                            }}
                          />
                        )}
                      </Each>
                    </View>
                    <If when={leaving()}>
                      {(items) => (
                        <View
                          style={{
                            ...row,
                            position: "absolute",
                            left: 0,
                            top: 0,
                            pointerEvents: "none",
                            ...leavingMotion.style(),
                          }}
                        >
                          <Each of={items()} key={(item) => item.key}>
                            {(r) => (
                              <SegmentGhost
                                data={r()}
                                compact={compact()}
                                phone={props.phone}
                              />
                            )}
                          </Each>
                        </View>
                      )}
                    </If>
                  </View>
                </Scroll>
              }
            >
              <AllHostsOverview
                entries={allHosts()}
                currentMachineId={displayedMachineId()}
                onSelect={selectHostFromOverview}
                onClose={() => {
                  overviewOpen.set(false);
                }}
              />
            </HoverCard>
          </If>
        </View>
      </If>
      <If when={selected()}>
        {(target) => (
          <Modal
            phone={props.phone}
            title={uiText("subTitle")}
            subtitle={[machine()?.name, status(target().key)].join(" · ")}
            headerActions={
              <Button
                label={uiText("subRefresh")}
                tooltip={uiText("subRefresh")}
                iconOnly
                icon="refresh"
                tone="ghost"
                labelTone="muted"
                size={control.md}
                busy={busy().includes(target().key)}
                spinIcon
                disabled={!online()}
                onPress={() => void refreshSource(target())}
              />
            }
            modalFocus
            onClose={() => {
              selected.set(null);
            }}
          >
            <SmoothScroll
              style={{ flexShrink: 1, maxHeight: windowSize().height * 0.72 }}
            >
              <If when={detail()}>
                {(r) => <Details reading={r()} now={now()} />}
              </If>
            </SmoothScroll>
          </Modal>
        )}
      </If>
    </>
  );
}

export function MagpieSetting(props: { machineId?: string } = {}): JSX.Element {
  const host = useHost();
  follow(() => "subscription");
  const pending = signal(false);
  holdHostWhile(pending);
  async function change(machineId: string, enabled: boolean): Promise<void> {
    pending.set(true);
    try {
      await host.call(
        "subscription",
        "setMagpie",
        { machineId, enabled },
        { timeoutMs },
      );
    } catch {
      showToast({ title: uiText("subMagpieFailed"), tone: "warning" });
    } finally {
      pending.set(false);
    }
  }
  return (
    <Each
      of={host
        .list<SubscriptionMachine>("subscription")
        .filter(
          (m) =>
            (props.machineId === undefined ||
              props.machineId === "" ||
              props.machineId === m.machineId) &&
            ((m.magpieDetected ?? false) ||
              (m.useMagpie ?? false) ||
              m.magpieUnread === true),
        )}
      key={(m) => m.machineId}
    >
      {(m) => {
        const machine = (): MachineView | undefined =>
          host
            .list<MachineView>("machines")
            .find((one) => one.id === m().machineId);
        // The saved quotas are there and could not be read: said so, in place of what the
        // switch does.
        const unread = (): boolean => m().magpieUnread === true;
        return (
          <SettingGroup title={uiText("subTitle")}>
            <SettingRow
              name={uiText("subMagpie")}
              hint={uiText(unread() ? "subMagpieUnreadHint" : "subMagpieHint", {
                name: machine()?.name,
              })}
            >
              <ToggleSwitch
                label={uiText("subMagpie")}
                checked={m().useMagpie === true}
                disabled={
                  pending() ||
                  machine()?.status !== "online" ||
                  host.state().status !== "open" ||
                  // Never found to be there: nothing to turn on until it can be read.
                  (unread() &&
                    m().magpieDetected !== true &&
                    m().useMagpie !== true)
                }
                onChange={(on) => void change(m().machineId, on)}
              />
            </SettingRow>
          </SettingGroup>
        );
      }}
    </Each>
  );
}
