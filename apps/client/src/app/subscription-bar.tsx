import {
  SUBSCRIPTION_STANDS_MS,
  type MachineView,
  type SubscriptionMachine,
  type SubscriptionSource,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  reduceMotion,
  Scroll,
  signal,
  untracked,
  View,
  windowSize,
  type JSX,
} from "nsh";
import { showToast } from "../components/toast";
import { uiText, useText } from "../i18n";
import { holdHostWhile } from "../pages/settings/host-switch";
import { follow, useHost } from "../services/host";
import {
  Button,
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
  Label,
  Modal,
  SettingGroup,
  SettingRow,
  ToggleSwitch,
  colors,
  row,
  SmoothScroll,
  motion,
  passing,
  dotSize,
  StatusDot,
  border,
  control,
  icon,
  radius,
  space,
  popupSurface,
} from "../ui";
import {
  nextCarouselMachineId,
  orderSubscriptionHosts,
  readingKey,
  resolvePreferredSubscriptionMachine,
  type SubscriptionSummary,
} from "./subscription-machines";
import {
  SegmentGhost,
  Segment,
  AllHostsOverview,
  Details,
} from "./subscription-overview";

const timeoutMs = 40_000;
const carouselIntervalMs = 30_000;
const fullWidth = 880;
const overviewWidth = 360;

interface SubscriptionTarget {
  source: SubscriptionSource;
  profileId?: string;
  key: string;
}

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

  let lastPreferred: string | undefined = undefined;
  let alignedPreferred = false;
  let manualChoice = false;
  let previousDisplayedId: string | undefined = undefined;
  let transitionRun = 0;

  async function playExit(direction: 1 | -1, run: number): Promise<void> {
    await leavingMotion.play(
      {
        keyframes: {
          opacity: [1, 0],
          translateY: [0, -direction * motion.carousel.shift],
        },
        duration: motion.carousel.exit,
        easing: motion.close,
      },
      true,
    );
    if (run === transitionRun) {
      leaving.set(null);
    }
  }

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
        void playExit(direction, run);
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
      const chooseFallback = (): string => {
        if (
          preferred !== undefined &&
          preferred !== "" &&
          ids.includes(preferred)
        ) {
          return preferred;
        }
        return primary !== undefined && primary !== "" && ids.includes(primary)
          ? primary
          : ids[0];
      };
      const fallback = chooseFallback();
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
    if (
      (props.hidden || carouselHosts().length === 0 || reduceMotion()) &&
      untracked(leaving) !== null
    ) {
      ++transitionRun;
      leaving.set(null);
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
    const direction: 1 | -1 = prevIdx !== -1 && nextIdx < prevIdx ? -1 : 1;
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

  const showBar = (): boolean =>
    !props.hidden && (visible().length > 0 || hasSettings());
  const settingsTitle = (): string => text("settings");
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
            <View style={{ flexShrink: 1, minWidth: 0 }}>
              <HoverCard
                open={overviewOpen() && selected() === null}
                openDelay={motion.menuIn}
                closeDelay={motion.menuIn}
                onOpenChange={(next, event) => {
                  if (event.reason === "triggerPress") {
                    return;
                  }
                  if (next && selected() !== null) {
                    return;
                  }
                  overviewOpen.set(next);
                }}
              >
                <HoverCardTrigger>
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
                </HoverCardTrigger>
                <HoverCardContent
                  side="top"
                  align="start"
                  sideOffset={space[4]}
                  collisionPadding={space[8]}
                  style={{
                    padding: 0,
                    width: Math.min(
                      overviewWidth,
                      windowSize().width - space[16],
                    ),
                    ...popupSurface(c()),
                    overflow: "hidden",
                  }}
                >
                  <AllHostsOverview
                    entries={allHosts()}
                    currentMachineId={displayedMachineId()}
                    onSelect={selectHostFromOverview}
                    onClose={() => {
                      overviewOpen.set(false);
                    }}
                  />
                </HoverCardContent>
              </HoverCard>
            </View>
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
