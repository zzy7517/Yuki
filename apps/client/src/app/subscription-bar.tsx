import {
  SUBSCRIPTION_SOURCES,
  SUBSCRIPTION_STANDS_MS,
  subscriptionIsStale,
  type MachineView,
  type SubscriptionMachine,
  type SubscriptionReading,
  type SubscriptionSource,
  type SubscriptionWindow,
  type SubscriptionPool,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  Image,
  Scroll,
  signal,
  untracked,
  View,
  windowSize,
} from "nsh";
import { colors, focusRing, grow, row, SmoothScroll } from "../components";
import { touchSlop } from "../components/menu";
import { logoSource } from "../components/model-logos";
import { runtimeLogo } from "../components/runtime-logos";
import { showToast } from "../components/toast";
import { border, control, icon, space, weight } from "../components/tokens";
import { uiText } from "../i18n";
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
} from "../ui";
import { createPressable } from "../ui/behaviors";

const names = {
  antigravity: "Antigravity",
  cursor: "Cursor",
  codex: "Codex",
  claude: "Claude Code",
  vibe: "Mistral Vibe",
};
const hour = 3600000;
const timeoutMs = 40000;
const fullWidth = 880;
const valueWidth = 56;
const resetWidth = 104;
const unknown = "--";

function duration(w: SubscriptionWindow) {
  const ms = w.durationMs;
  if (!ms) return w.label;
  if (ms === 168 * hour) return uiText("subWeek");
  if (ms % (24 * hour) === 0) return uiText("subDays", { n: ms / (24 * hour) });
  if (ms % hour === 0) return uiText("subHours", { n: ms / hour });
  return uiText("subMinutes", { n: Math.round(ms / 60000) });
}

function poolName(pool: SubscriptionPool) {
  const name = pool.name ?? "";
  if (/^gemini( models)?$/i.test(name)) return "Gemini";
  if (/claude.*gpt/i.test(name)) return "Claude/GPT";
  if (name === "Cursor Models") return uiText("subCursor");
  return name;
}

function value(w: SubscriptionWindow, now: number) {
  if (w.resetsAt !== undefined && w.resetsAt <= now) return undefined;
  return Number.isFinite(w.usedRatio) && w.usedRatio >= 0 && w.usedRatio <= 1
    ? w.usedRatio
    : undefined;
}
function percentage(ratio: number | undefined) {
  return ratio === undefined ? unknown : percentText(ratio * 100);
}
function problem(reading: SubscriptionReading) {
  switch (reading.reason) {
    case "machine_offline":
      return uiText("subOffline");
    case "not_installed":
      return uiText("subNotInstalled");
    case "credentials_rejected":
    case "credentials_expired":
    case "not_signed_in":
    case "credentials_missing":
      return uiText("subSignIn");
    case "no_subscription":
      return uiText("subNoPlan");
    case "rate_limited":
      return uiText("subLimit");
    case "timeout":
      return uiText("subTimeout");
    case "usage_unsupported":
    case "scope_missing":
      return uiText("subUnsupported");
    default:
      return uiText(reading.status === "error" ? "subFailed" : "subNoData");
  }
}
function windowName(
  source: SubscriptionSource,
  pool: SubscriptionPool,
  w: SubscriptionWindow,
) {
  if (source === "cursor") return uiText("subBilling");
  if (source === "vibe") {
    return `Vibe ${uiText("subBilling")}`;
  }
  return pool.scope === "unknown" ? w.label : duration(w);
}

interface Summary {
  reading: SubscriptionReading;
  peak: number;
  label: string;
}

function summary(
  reading: SubscriptionReading,
  now: number,
): Summary | undefined {
  let peak: number | undefined;
  let label = "";
  for (const pool of reading.pools) {
    for (const w of pool.windows) {
      const used = value(w, now);
      if (used === undefined || (peak !== undefined && used <= peak)) continue;
      peak = used;
      label = [poolName(pool), windowName(reading.source, pool, w)]
        .filter(Boolean)
        .join(" ");
    }
  }
  return peak === undefined ? undefined : { reading, peak, label };
}

function Mark(props: { source: SubscriptionSource }) {
  const c = colors();
  return (
    <Image
      fadeDuration={0}
      src={logoSource(runtimeLogo(props.source, names[props.source])!, c().ink)}
      style={{ width: icon.md, height: icon.md }}
    />
  );
}

function Segment(props: {
  data: Summary;
  now: number;
  compact: boolean;
  phone: boolean;
  open: () => void;
}) {
  const c = colors();
  const data = (): Summary => props.data;
  const title = () =>
    [
      names[data().reading.source],
      data().label,
      percentage(data().peak),
      subscriptionIsStale(data().reading, props.now) ? uiText("subStale") : "",
      data().reading.status === "ok" ? "" : problem(data().reading),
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
      tooltip={hint(title(), c)}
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
      <Mark source={data().reading.source} />
      <View
        style={{
          flexDirection: props.phone ? "column" : "row",
          alignItems: "center",
          gap: props.phone ? 0 : space[8],
        }}
      >
        <If when={data().label}>
          <Label
            variant="caption"
            lines={1}
            tone="mutedInk"
            style={{ maxWidth: props.phone ? resetWidth : resetWidth * 2 }}
          >
            {data().label}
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
    </View>
  );
}

function shortReset(at: number, now: number) {
  const date = new Date(at);
  const day =
    date.toDateString() === new Date(now).toDateString()
      ? uiText("usageToday")
      : [date.getMonth() + 1, date.getDate()].join("/");
  return (
    day +
    " " +
    [date.getHours(), date.getMinutes()]
      .map((n) => String(n).padStart(2, "0"))
      .join(":")
  );
}

function WindowRow(props: {
  label: string;
  window: SubscriptionWindow;
  now: number;
}) {
  const c = colors();
  const expanded = signal(false);
  const used = () => value(props.window, props.now);
  const at = () => props.window.resetsAt;
  const reset = () => {
    const time = at();
    if (time === undefined) return unknown;
    return time <= props.now
      ? uiText("subExpired")
      : shortReset(time, props.now);
  };
  const full = () =>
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
      onPress={at() === undefined ? undefined : () => expanded.set(!expanded())}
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

function Details(props: { reading: SubscriptionReading; now: number }) {
  const c = colors();
  const reading = () => props.reading;
  const sample = () => reading().sampledAt;
  const stamp = () =>
    [
      reading().viaMagpie ? "Magpie" : "",
      reading().pools.length > 0 &&
      (subscriptionIsStale(reading(), props.now) ||
        reading().status === "error")
        ? uiText("subStale")
        : "",
      sample()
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
          {names[reading().source]}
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
          {problem(reading())}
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

export function SubscriptionBar(props: {
  projectId?: string | null | undefined;
  phone: boolean;
  hidden: boolean;
}) {
  const host = useHost();
  const c = colors();
  follow(() => "subscription");
  const machine = computed(() => {
    const id = props.projectId
      ? host.projects().find((p) => p.id === props.projectId)?.machineId
      : host.primaryId();
    return host.list<MachineView>("machines").find((m) => m.id === id);
  });
  const online = () =>
    host.state().status === "open" && machine()?.status === "online";
  const current = () =>
    host
      .list<SubscriptionMachine>("subscription")
      .find((m) => m.machineId === machine()?.id);
  const now = signal(Date.now());
  const visible = computed(() => {
    const readings = current()?.readings;
    return SUBSCRIPTION_SOURCES.flatMap((source) => {
      const reading = readings?.find((r) => r.source === source);
      if (
        !reading ||
        reading.status === "idle" ||
        reading.status === "unavailable"
      ) {
        return [];
      }
      return summary(reading, now()) ?? [];
    });
  });
  const selected = signal<SubscriptionSource | null>(null);
  const busy = signal<SubscriptionSource[]>([]);
  const failed = signal<SubscriptionSource | null>(null);
  const detail = computed(
    () => visible().find((item) => item.reading.source === selected())?.reading,
  );
  effect(() => {
    if (selected() && !detail()) {
      selected.set(null);
    }
  });
  const compact = () => windowSize().width < fullWidth;
  const tick = setInterval(() => now.set(Date.now()), 30_000);
  cleanup(() => clearInterval(tick));
  let generation = 0;
  async function refresh(source?: SubscriptionSource): Promise<void> {
    const machineId = machine()?.id;
    if (!machineId || !online() || (source && busy().includes(source))) {
      return;
    }
    const request = generation;
    const before = current()?.readings.find((r) => r.source === source);
    if (source) {
      busy.update((sources) => [...sources, source]);
    }
    try {
      const result = await host.call(
        "subscription",
        "refresh",
        source
          ? { machineId, source, force: true }
          : { machineId, force: false },
        { timeoutMs },
      );
      if (request !== generation) return;
      if (!source || failed() === source) {
        failed.set(null);
      }
      now.set(Date.now());
      if (
        source &&
        selected() === source &&
        before &&
        result.readings.find((r) => r.source === source)?.readAt ===
          before.readAt
      )
        showToast({ title: uiText("subCached") });
    } catch {
      // A transport failure doesn't replace any of the host's samples.
      if (source && request === generation) {
        failed.set(source);
      }
    } finally {
      if (source && request === generation) {
        busy.update((sources) => sources.filter((s) => s !== source));
      }
    }
  }
  const active = computed(() => (online() ? machine()?.id : undefined));
  cleanup(() => {
    generation++;
  });
  effect(() => {
    const id = active();
    selected.set(null);
    generation++;
    busy.set([]);
    failed.set(null);
    if (!id) return;
    untracked(() => void refresh());
    const timer = setInterval(() => void refresh(), SUBSCRIPTION_STANDS_MS);
    cleanup(() => clearInterval(timer));
  });
  // A completed login discards the previous account's sample on the host.
  // Request the newly idle source even if the machine itself didn't change.
  let previous: SubscriptionMachine | undefined;
  effect(() => {
    const next = current();
    const old = previous;
    previous = next;
    if (!old || old.machineId !== next?.machineId || !active()) return;
    if (
      next.readings.some(
        (r) =>
          r.status === "idle" &&
          old.readings.some(
            (prev) => prev.source === r.source && prev.status !== "idle",
          ),
      )
    ) {
      // Invalidate the old account's in-flight UI state too. Only the host
      // subscription publishes readings, never a late RPC return value.
      generation++;
      busy.set([]);
      failed.set(null);
      untracked(() => void refresh());
    }
  });
  const status = (source?: SubscriptionSource): string => {
    if (!online()) {
      return uiText("subOffline");
    }
    if (source && failed() === source) {
      return uiText("subFailed");
    }
    return uiText(source || compact() ? "subUsed" : "subPeak");
  };
  return (
    <>
      <If when={!props.hidden && visible().length > 0}>
        <View
          testID="subscription-bar"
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
          <Label variant="small" tone="muted" lines={1}>
            {status()}
          </Label>
          <If when={machine()?.kind === "ssh"}>
            <Label
              variant="caption"
              tone="muted"
              lines={1}
              style={{ maxWidth: space[64] }}
            >
              {machine()?.name}
            </Label>
          </If>
          <Scroll
            horizontal
            scrollbar={false}
            style={{
              flexShrink: 1,
              minWidth: 0,
              height: props.phone ? control.touch : control.md,
            }}
          >
            <View style={row}>
              <Each of={visible()} key={(item) => item.reading.source}>
                {(r) => (
                  <Segment
                    data={r()}
                    compact={compact()}
                    phone={props.phone}
                    now={now()}
                    open={() => selected.set(r().reading.source)}
                  />
                )}
              </Each>
            </View>
          </Scroll>
        </View>
      </If>
      <If when={selected()}>
        {(source) => (
          <Modal
            phone={props.phone}
            title={uiText("subTitle")}
            subtitle={[machine()?.name, status(source())].join(" · ")}
            headerActions={
              <Button
                label={uiText("subRefresh")}
                tooltip={uiText("subRefresh")}
                iconOnly
                icon="refresh"
                tone="ghost"
                labelTone="muted"
                size={control.md}
                busy={busy().includes(source())}
                spinIcon
                disabled={!online()}
                onPress={() => void refresh(source())}
              />
            }
            modalFocus
            onClose={() => selected.set(null)}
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

export function MagpieSetting(props: { machineId?: string } = {}) {
  const host = useHost();
  follow(() => "subscription");
  const pending = signal(false);
  async function change(machineId: string, enabled: boolean) {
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
            (!props.machineId || props.machineId === m.machineId) &&
            (m.magpieDetected || m.useMagpie || m.magpieUnread === true),
        )}
      key={(m) => m.machineId}
    >
      {(m) => {
        const machine = () =>
          host
            .list<MachineView>("machines")
            .find((one) => one.id === m().machineId);
        // The saved quotas are there and could not be read: said so, in place of what the
        // switch does.
        const unread = () => m().magpieUnread === true;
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
                  (unread() && !m().magpieDetected && m().useMagpie !== true)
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
