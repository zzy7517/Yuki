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
} from "@eta/client-contracts";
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
import { colors, grow, row, SmoothScroll } from "../components";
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
  Icon,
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
};
const hour = 3600000;
const timeoutMs = 40000;
const fullWidth = 1100;
const detailsHeight = 388;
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
function summary(reading: SubscriptionReading, now: number) {
  // The compact meter shows the most consumed window, never a sum across pools.
  let peak: number | undefined;
  const groups = reading.pools.map((pool) => {
    const windows = pool.windows.map((w) => {
      const used = value(w, now);
      if (used !== undefined && (peak === undefined || used > peak))
        peak = used;
      return [
        percentage(used),
        reading.source === "cursor"
          ? ""
          : pool.scope === "unknown"
            ? w.label
            : duration(w),
      ]
        .filter(Boolean)
        .join(" ");
    });
    return [poolName(pool), windows.join(" · ")].filter(Boolean).join(" ");
  });
  return { peak, text: groups.join("  |  ") || unknown };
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
  reading: SubscriptionReading;
  now: number;
  compact: boolean;
  open: () => void;
}) {
  const c = colors();
  const data = computed(() => summary(props.reading, props.now));
  const title = () =>
    [
      names[props.reading.source],
      data().text,
      props.reading.status === "ok" ? "" : problem(props.reading),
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
        height: control.md,
        gap: space[4],
        paddingHorizontal: props.compact ? space[4] : space[8],
        cursor: "pointer",
      }}
    >
      <Mark source={props.reading.source} />
      <If when={!props.compact && data().peak !== undefined}>
        <View style={{ width: space[48], marginHorizontal: space[4] }}>
          <Meter value={data().peak ?? 0} max={1} tone="muted" />
        </View>
      </If>
      <Label variant="small" lines={1} tone="mutedInk">
        {props.compact ? percentage(data().peak) : data().text}
      </Label>
      <If
        when={
          props.reading.status === "error" ||
          subscriptionIsStale(props.reading, props.now)
        }
      >
        <Icon name="warning" size={icon.sm} tone="warningInk" />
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
      subscriptionIsStale(reading(), props.now) || reading().status === "error"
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
        borderBottomWidth: border.hair,
        borderColor: c().border,
      }}
    >
      <View style={{ ...row, gap: space[8] }}>
        <Mark source={reading().source} />
        <Label weight={weight.strong}>{names[reading().source]}</Label>
      </View>
      <If when={stamp()}>
        <Label variant="caption" tone="muted">
          {stamp()}
        </Label>
      </If>
      <If when={reading().status !== "ok"}>
        <Label variant="small" tone="muted">
          {problem(reading())}
        </Label>
      </If>
      <Each of={reading().pools} key={(pool) => pool.id}>
        {(pool) => (
          <View style={{ gap: space[8] }}>
            <Each of={pool().windows} key={(w) => w.id}>
              {(w) => (
                <View style={{ gap: space[4] }}>
                  <View style={{ ...row, gap: space[8] }}>
                    <Label variant="small" style={grow}>
                      {[
                        poolName(pool()),
                        reading().source === "cursor"
                          ? uiText("subBilling")
                          : pool().scope === "unknown"
                            ? w().label
                            : duration(w()),
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </Label>
                    <Label variant="small" weight={weight.medium}>
                      {percentage(value(w(), props.now))}
                    </Label>
                  </View>
                  <If when={value(w(), props.now) !== undefined}>
                    <Meter value={w().usedRatio} max={1} tone="muted" />
                    <If when={w().resetsAt}>
                      {(at) => (
                        <Label variant="caption" tone="muted">
                          {uiText("subReset", {
                            time: localTime(new Date(at()).toISOString()),
                          })}
                        </Label>
                      )}
                    </If>
                  </If>
                </View>
              )}
            </Each>
          </View>
        )}
      </Each>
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
  const readings = computed(() =>
    SUBSCRIPTION_SOURCES.map(
      (source): SubscriptionReading =>
        current()?.readings.find((r) => r.source === source) ?? {
          source,
          status: "idle",
          pools: [],
          rateLimited: false,
        },
    ),
  );
  const selected = signal<SubscriptionSource | null>(null);
  const busy = signal(false);
  const failed = signal(false);
  const now = signal(Date.now());
  const compact = () => windowSize().width < fullWidth;
  const tick = setInterval(() => now.set(Date.now()), 30_000);
  cleanup(() => clearInterval(tick));
  let generation = 0;
  async function refresh(force: boolean) {
    const machineId = machine()?.id;
    if (!machineId || !online() || busy()) return;
    const request = ++generation;
    const before = readings();
    busy.set(true);
    try {
      const result = await host.call(
        "subscription",
        "refresh",
        { machineId, force },
        { timeoutMs },
      );
      if (request !== generation) return;
      failed.set(false);
      now.set(Date.now());
      if (
        force &&
        result.readings.every((r) =>
          before.some(
            (old) => old.source === r.source && old.readAt === r.readAt,
          ),
        )
      )
        showToast({ title: uiText("subCached") });
    } catch {
      if (request === generation) failed.set(true);
    } finally {
      if (request === generation) busy.set(false);
    }
  }
  const active = computed(() => (online() ? machine()?.id : undefined));
  effect(() => {
    const id = active();
    generation++;
    busy.set(false);
    failed.set(false);
    if (!id) return;
    untracked(() => void refresh(false));
    const timer = setInterval(
      () => void refresh(false),
      SUBSCRIPTION_STANDS_MS,
    );
    cleanup(() => clearInterval(timer));
  });
  // A completed login discards the previous account's sample on the host.
  // Request the newly idle source even if the machine itself didn't change.
  const idle = computed(
    () => current()?.readings.some((r) => r.status === "idle") ?? false,
  );
  effect(() => {
    if (idle()) untracked(() => void refresh(false));
  });
  const status = () =>
    !online()
      ? uiText("subOffline")
      : failed()
        ? uiText("subFailed")
        : uiText("subUsed");
  return (
    <>
      <If when={!props.hidden}>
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
            style={{ flexShrink: 1, minWidth: 0, height: control.md }}
          >
            <View style={row}>
              <Each of={readings()} key={(r) => r.source}>
                {(r) => (
                  <Segment
                    reading={r()}
                    compact={compact()}
                    now={now()}
                    open={() => selected.set(r().source)}
                  />
                )}
              </Each>
            </View>
          </Scroll>
          <Button
            label={uiText("subRefresh")}
            tooltip={uiText("subRefresh")}
            iconOnly
            icon="refresh"
            tone="ghost"
            labelTone="muted"
            size={control.md}
            busy={busy()}
            spinIcon
            disabled={!online()}
            onPress={() => void refresh(true)}
          />
        </View>
      </If>
      <If when={selected()}>
        {(source) => (
          <Modal
            phone={props.phone}
            title={uiText("subTitle")}
            subtitle={[machine()?.name, status()].join(" · ")}
            height={detailsHeight}
            onClose={() => selected.set(null)}
          >
            <SmoothScroll style={grow}>
              <Each
                of={readings().filter((r) => r.source === source())}
                key={(r) => r.source}
              >
                {(r) => <Details reading={r()} now={now()} />}
              </Each>
            </SmoothScroll>
          </Modal>
        )}
      </If>
    </>
  );
}

export function MagpieSetting() {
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
        .filter((m) => m.magpieDetected || m.useMagpie)}
      key={(m) => m.machineId}
    >
      {(m) => {
        const machine = () =>
          host
            .list<MachineView>("machines")
            .find((one) => one.id === m().machineId);
        return (
          <SettingGroup title={uiText("subTitle")}>
            <SettingRow
              name={uiText("subMagpie")}
              hint={uiText("subMagpieHint", { name: machine()?.name })}
            >
              <ToggleSwitch
                label={uiText("subMagpie")}
                checked={m().useMagpie === true}
                disabled={
                  pending() ||
                  machine()?.status !== "online" ||
                  host.state().status !== "open"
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
