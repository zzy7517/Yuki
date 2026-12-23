import { executorOf } from "@yuki/client-contracts";
import type { BoardTaskView, ProjectView } from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  Image,
  lifecycle,
  PanResponder,
  reduceMotion,
  Scroll,
  signal,
  View,
} from "nsh";
import yukiLogo from "../../../assets/Yuki-Logo.png";
import type { Layout } from "../../components";
import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { RuntimeMark } from "../../components/runtime-mark";
import { StatusDot } from "../../components/status-dot";
import {
  border,
  control,
  icon,
  opacity,
  radius,
  shadow,
  sheen,
  space,
  weight,
} from "../../components/tokens";
import { localizedText, uiText } from "../../i18n";
import { projectsOf } from "../../services/bindings";
import { useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import {
  buildAstrolabeSvg,
  type ConstellationId,
  formatSiderealReadout,
  projectAstrolabe,
  type ProjectedStar,
  rotateSkyPoint,
  shortestAngleDelta,
  starStateOfTask,
  starToneColor,
} from "./astrolabe-sky";
import { taskExecutorRuntime } from "./facts";
import { statusName, TaskRunLine } from "./status";

/** Named layout constants on the 4px design grid (`design-grid`). */
const coreSize = 84;
const coreInnerSize = 76;
const coreImageSize = 96;
const starHitSize = 36;
const starLabelWidth = 132;
const constellationLabelWidth = 148;
const focusBarMaxWidth = 864;
const focusTitleMaxWidth = 340;
const phoneDomeHeight = 360;
const tabletDomeHeight = 520;
const dragThreshold = 4;
const stepAngleRad = (18 * Math.PI) / 180;
const driftStepRad = 0.0045;
const inertiaFriction = 0.9;
const tickMs = 32;

function executorLabel(
  task: BoardTaskView,
  agentOf: (id: string) => { name: string; runtime: string } | undefined,
): string {
  const id = executorOf(task);
  if (!id) return uiText("unassigned");
  const found = agentOf(id);
  if (found) return found.name;
  if (id.startsWith("runtime:")) {
    const rt = id.slice("runtime:".length);
    return rt ? runtimeName(rt) : uiText("unassigned");
  }
  return uiText("taskDeletedAgent");
}

function starDisplayName(star: ProjectedStar): string {
  return localizedText(star.en, star.zh);
}

/**
 * Rotatable real-constellation astrolabe view for Setsuna tasks.
 * Zero host/backend changes: maps real workspace tasks onto 5 authentic constellations
 * (Ursa Major, Cassiopeia, Orion, Cygnus, Lyra) and uses real host actions to open or approve them.
 */
export function TaskWorkspaceAstrolabe(props: {
  layout: Layout;
  items: BoardTaskView[];
  selected?: string;
  hidden?: boolean;
  canCreate: boolean;
  onOpen: (id: string) => void;
  onCreate: () => void;
}) {
  const host = useHost();
  const c = colors();
  const phone = () => props.layout === "phone";

  const filter = signal<ConstellationId | "all">("all");
  const selectedId = signal("");
  const viewport = signal({ width: 0, height: 0 });
  const angleRad = signal(0);
  const autoDrift = signal(!reduceMotion());
  const dragging = signal(false);
  const approvingId = signal("");

  let velocity = 0;
  let targetAngle: number | null = null;
  let dragStartAngle = 0;
  let timer: ReturnType<typeof setInterval> | undefined;

  const projection = computed(() => projectAstrolabe(props.items));

  const effectiveSelectedId = computed(() => {
    const cur = selectedId();
    if (cur && projection().starById.has(cur)) return cur;
    if (props.selected) {
      const match = projection().stars.find(
        (s) => s.task?.id === props.selected,
      );
      if (match) return match.id;
    }
    return "";
  });

  const selectedStar = computed(() =>
    effectiveSelectedId()
      ? projection().starById.get(effectiveSelectedId())
      : undefined,
  );

  const domeSize = computed(() => {
    const vp = viewport();
    const width = vp.width > 0 ? vp.width : phone() ? 360 : 960;
    const height =
      vp.height > 0
        ? vp.height
        : phone()
          ? phoneDomeHeight
          : props.layout === "tablet"
            ? tabletDomeHeight
            : 640;
    const radius = Math.max(
      108,
      Math.min(width * (phone() ? 0.34 : 0.32), height * 0.41, 340),
    );
    return { width, height, cx: width / 2, cy: height / 2, radius };
  });

  const svgSrc = computed(() => {
    const { width, height, radius } = domeSize();
    return `data:image/svg+xml,${encodeURIComponent(
      buildAstrolabeSvg({
        width,
        height,
        radius,
        angleRad: angleRad(),
        projection: projection(),
        filter: filter(),
        selectedId: effectiveSelectedId(),
        colors: c(),
      }),
    )}`;
  });

  const readout = computed(() => formatSiderealReadout(angleRad()));

  const visible = computed(
    () =>
      !props.hidden &&
      !props.selected &&
      lifecycle() !== "background" &&
      host.state().status === "open",
  );

  const canAnimate = computed(() => visible() && !reduceMotion());

  function stopTimer() {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function ensureMotionLoop() {
    if (!canAnimate() || timer !== undefined) return;
    timer = setInterval(() => {
      if (!canAnimate()) {
        stopTimer();
        return;
      }
      if (dragging()) return;
      const cur = angleRad();
      if (targetAngle !== null) {
        const diff = shortestAngleDelta(cur, targetAngle);
        if (Math.abs(diff) < 0.004) {
          angleRad.set(targetAngle);
          targetAngle = null;
        } else {
          angleRad.set(cur + diff * 0.16);
        }
        velocity *= 0.8;
        return;
      }
      if (Math.abs(velocity) > 0.0006) {
        angleRad.set(cur + velocity);
        velocity *= inertiaFriction;
        return;
      }
      velocity = 0;
      if (autoDrift()) {
        angleRad.set(cur + driftStepRad);
      } else {
        stopTimer();
      }
    }, tickMs);
  }

  effect(() => {
    if (canAnimate() && (autoDrift() || targetAngle !== null)) {
      ensureMotionLoop();
    } else if (!canAnimate()) {
      velocity = 0;
      targetAngle = null;
      stopTimer();
    }
  });

  cleanup(stopTimer);

  function nudgeRotation(deltaRad: number) {
    targetAngle = null;
    if (canAnimate()) {
      velocity = Math.max(-0.18, Math.min(0.18, velocity + deltaRad * 0.25));
      ensureMotionLoop();
    } else {
      angleRad.set(angleRad() + deltaRad);
    }
  }

  function glideTo(nextRad: number) {
    if (canAnimate()) {
      targetAngle = nextRad;
      velocity = 0;
      ensureMotionLoop();
    } else {
      targetAngle = null;
      velocity = 0;
      angleRad.set(nextRad);
    }
  }

  function chooseConstellation(next: ConstellationId | "all") {
    filter.set(next);
    if (next === "all") {
      targetAngle = null;
      return;
    }
    const found = projection().constellations.find((x) => x.spec.id === next);
    if (found) {
      glideTo((found.spec.focusAngleDeg * Math.PI) / 180);
    }
  }

  function jumpToNextAttention() {
    const list = projection().attentionStars;
    if (!list.length) return;
    const idx = list.findIndex((s) => s.id === effectiveSelectedId());
    const next = list[(idx + 1) % list.length]!;
    selectedId.set(next.id);
    if (next.constId !== "outer-ring") {
      const found = projection().constellations.find(
        (x) => x.spec.id === next.constId,
      );
      if (found) glideTo((found.spec.focusAngleDeg * Math.PI) / 180);
    }
  }

  async function approveStar(star: ProjectedStar) {
    const task = star.task;
    if (!task || task.status !== "in_review" || task.subtasks?.total) return;
    if (!host.can("tasks.update") || approvingId()) return;
    approvingId.set(task.id);
    try {
      await host.action(() =>
        host.optimistic(task.id, { status: "done" }, () =>
          host.call("tasks", "update", { taskId: task.id, status: "done" }),
        ),
      );
    } finally {
      approvingId.set("");
    }
  }

  const panResponder = PanResponder.create({
    onStartShouldSetPanResponder: () => false,
    onMoveShouldSetPanResponder: (_, gesture) =>
      Math.hypot(gesture.dx, gesture.dy) > dragThreshold,
    onPanResponderGrant: () => {
      targetAngle = null;
      velocity = 0;
      dragStartAngle = angleRad();
      dragging.set(true);
    },
    onPanResponderMove: (_, gesture) => {
      const denom = Math.max(140, domeSize().radius);
      const delta = (gesture.dx - gesture.dy * 0.25) / denom;
      angleRad.set(dragStartAngle + delta);
    },
    onPanResponderRelease: (_, gesture) => {
      dragging.set(false);
      if (canAnimate()) {
        const denom = Math.max(140, domeSize().radius);
        const flick = (gesture.vx - gesture.vy * 0.25) / (denom * 36);
        if (Math.abs(flick) > 0.002) {
          velocity = Math.max(-0.16, Math.min(0.16, flick));
          ensureMotionLoop();
        }
      }
    },
    onPanResponderTerminate: () => {
      dragging.set(false);
    },
  });

  const constellationNameOf = (star: ProjectedStar): string => {
    if (star.constId === "outer-ring") return uiText("astrolabeOuterRing");
    const found = projection().constellations.find(
      (x) => x.spec.id === star.constId,
    );
    return found ? localizedText(found.spec.en, found.spec.zh) : "";
  };

  const projectNameOf = (task: BoardTaskView): string => {
    const firstId = projectsOf(task)[0];
    if (!firstId) return uiText("dispatchUnassignedSector");
    const found = host
      .projects()
      .find((entry) => entry.kind === "project" && entry.id === firstId);
    return found?.name ?? uiText("dispatchUnassignedSector");
  };

  const SkyDome = () => (
    <View
      testID="task-astrolabe-dome"
      {...panResponder.panHandlers}
      onLayout={({ bounds }) => {
        const { width, height } = bounds.size;
        const prev = viewport();
        if (
          Math.abs(prev.width - width) > 1 ||
          Math.abs(prev.height - height) > 1
        ) {
          viewport.set({ width, height });
        }
      }}
      onWheel={(event) => {
        const raw =
          Math.abs(event.delta.x) > Math.abs(event.delta.y)
            ? event.delta.x
            : event.delta.y;
        nudgeRotation(raw * 0.0024);
      }}
      style={
        phone()
          ? {
              height: phoneDomeHeight,
              flexShrink: 0,
              overflow: "hidden",
              backgroundColor: c().canvas,
              cursor: dragging() ? "grabbing" : "grab",
            }
          : {
              ...grow,
              overflow: "hidden",
              backgroundColor: c().canvas,
              cursor: dragging() ? "grabbing" : "grab",
            }
      }
    >
      {/* Theme-aware Celestial Astrolabe SVG */}
      <Image
        accessibilityElementsHidden
        src={svgSrc()}
        fadeDuration={0}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: domeSize().width,
          height: domeSize().height,
          pointerEvents: "none",
        }}
      />

      {/* Upright Constellation Names (rotate in position, stay horizontal!) */}
      <Each
        of={projection().constellations}
        key={(item) => `cname-${item.spec.id}`}
      >
        {(item) => {
          const pos = () => {
            const { cx, cy, radius } = domeSize();
            return rotateSkyPoint(
              item().spec.labelPos[0],
              item().spec.labelPos[1],
              angleRad(),
              cx,
              cy,
              radius,
            );
          };
          const inFilter = () =>
            filter() === "all" || filter() === item().spec.id;
          return (
            <View
              style={{
                position: "absolute",
                left: pos().x - constellationLabelWidth / 2,
                top: pos().y - space[8],
                width: constellationLabelWidth,
                alignItems: "center",
                opacity: inFilter() ? 1 : opacity.disabled,
                pointerEvents: "none",
              }}
            >
              <Label
                variant="caption"
                weight={item().complete ? weight.strong : weight.medium}
                tone={item().complete ? "warning" : "muted"}
                lines={1}
              >
                {`${localizedText(item().spec.en, item().spec.zh)} · ${item().lit}/${item().total}`}
              </Label>
            </View>
          );
        }}
      </Each>

      {/* Interactive Rotated Star Hit-Targets & Upright Star Names */}
      <Each of={projection().stars} key={(star) => star.id}>
        {(star) => {
          const pos = () => {
            const { cx, cy, radius } = domeSize();
            return rotateSkyPoint(
              star().nx,
              star().ny,
              angleRad(),
              cx,
              cy,
              radius,
            );
          };
          const isSel = () => effectiveSelectedId() === star().id;
          const inFilter = () =>
            filter() === "all" ||
            star().constId === filter() ||
            star().constId === "outer-ring";
          const openTask = () =>
            star().task && star().state !== "lit" ? star().task : undefined;
          const showStarNameOnly = () =>
            !phone() && !openTask() && (isSel() || filter() === star().constId);
          const detailText = () =>
            star().task
              ? `#${star().task!.number} ${star().task!.title}`
              : uiText("astrolabeUnlitTitle");
          return (
            <>
              <View
                testID={`astrolabe-star-${star().id}`}
                role="button"
                accessibilityLabel={uiText("astrolabeStarLabel", {
                  constellation: constellationNameOf(star()),
                  star: starDisplayName(star()),
                  detail: detailText(),
                })}
                accessibilityState={{ selected: isSel() }}
                onPress={() => selectedId.set(isSel() ? "" : star().id)}
                focusVisibleStyle={focusRing(c(), "inset")}
                style={{
                  position: "absolute",
                  left: pos().x - starHitSize / 2,
                  top: pos().y - starHitSize / 2,
                  width: starHitSize,
                  height: starHitSize,
                  borderRadius: radius.pill,
                  cursor: "pointer",
                  opacity: inFilter() ? 1 : opacity.disabled,
                }}
              />
              <If when={!phone() ? openTask() : undefined}>
                {(task) => (
                  <View
                    style={{
                      position: "absolute",
                      left: pos().x - starLabelWidth / 2,
                      top: pos().y + space[16],
                      width: starLabelWidth,
                      alignItems: "center",
                      gap: space[1],
                      opacity: inFilter() ? 1 : opacity.disabled,
                      pointerEvents: "none",
                    }}
                  >
                    <If
                      when={task().status === "in_progress"}
                      else={
                        <Label
                          variant="caption"
                          weight={weight.medium}
                          tone={
                            star().state === "review"
                              ? "warning"
                              : star().state === "failed"
                                ? "red"
                                : "muted"
                          }
                          mono
                          lines={1}
                        >
                          {`${starDisplayName(star())} #${task().number}`}
                        </Label>
                      }
                    >
                      <TaskRunLine task={task()} variant="caption" />
                    </If>
                    <Label
                      variant="caption"
                      weight={isSel() ? weight.strong : weight.medium}
                      tone="ink"
                      lines={1}
                    >
                      {task().title}
                    </Label>
                  </View>
                )}
              </If>
              <If when={showStarNameOnly()}>
                <View
                  style={{
                    position: "absolute",
                    left: pos().x - starLabelWidth / 2,
                    top: pos().y - space[24],
                    width: starLabelWidth,
                    alignItems: "center",
                    opacity: inFilter() ? 1 : opacity.disabled,
                    pointerEvents: "none",
                  }}
                >
                  <Label
                    variant="caption"
                    weight={weight.medium}
                    tone="mutedInk"
                    mono
                    lines={1}
                  >
                    {starDisplayName(star())}
                  </Label>
                </View>
              </If>
            </>
          );
        }}
      </Each>

      {/* Centered Circular Yuki Core (Polaris anchor — always upright!) */}
      <View
        testID="astrolabe-yuki-core"
        role="button"
        accessibilityLabel={uiText("astrolabeCoreLabel")}
        onPress={() => glideTo(0)}
        focusVisibleStyle={focusRing(c())}
        style={{
          position: "absolute",
          left: domeSize().cx - coreSize / 2,
          top: domeSize().cy - coreSize / 2,
          width: coreSize,
          height: coreSize,
          borderRadius: radius.pill,
          padding: space[4],
          alignItems: "center",
          justifyContent: "center",
          borderWidth: border.hair,
          borderColor: c().strong,
          backgroundColor: c().surface,
          boxShadow: shadow().popover,
          cursor: "pointer",
        }}
      >
        <View
          style={{
            width: coreInnerSize,
            height: coreInnerSize,
            borderRadius: radius.pill,
            overflow: "hidden",
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: c().canvas,
          }}
        >
          <Image
            accessibilityElementsHidden
            src={yukiLogo}
            fadeDuration={0}
            style={{
              width: coreImageSize,
              height: coreImageSize,
            }}
          />
        </View>
      </View>

      {/* Subtle Bottom-Right Sidereal Azimuth Readout */}
      <If when={!phone()}>
        <View
          style={{
            position: "absolute",
            right: space[16],
            bottom: space[12],
            pointerEvents: "none",
          }}
        >
          <Label variant="caption" tone="faint" mono>
            {uiText("astrolabeAzimuth", {
              lst: readout().lst,
              azimuth: readout().azimuth,
            })}
          </Label>
        </View>
      </If>

      {/* Whisper-Clean Floating Focus Pill on Desktop/Tablet */}
      <If when={!phone() ? selectedStar() : undefined}>
        {(star) => {
          const task = () => star().task;
          const rt = () =>
            task()
              ? taskExecutorRuntime(task()!, host.agentDisplay)
              : undefined;
          const canApprove = () =>
            Boolean(task()) &&
            task()!.status === "in_review" &&
            !task()!.subtasks?.total &&
            host.can("tasks.update");
          return (
            <View
              testID="astrolabe-focus-bar"
              style={{
                position: "absolute",
                left: space[24],
                right: space[24],
                bottom: space[16],
                alignItems: "center",
                pointerEvents: "box-none",
              }}
            >
              <View
                style={{
                  ...row,
                  maxWidth: focusBarMaxWidth,
                  paddingVertical: space[8],
                  paddingLeft: space[16],
                  paddingRight: space[8],
                  gap: space[12],
                  borderRadius: radius.pill,
                  borderWidth: border.hair,
                  borderColor: c().strong,
                  backgroundColor: c().surface,
                  boxShadow: shadow().popover,
                }}
              >
                <StatusDot
                  color={starToneColor(star().state, c())}
                  running={star().state === "running"}
                  failed={star().state === "failed"}
                />
                <Label variant="small" weight={weight.strong} mono>
                  {`${constellationNameOf(star())} · ${starDisplayName(star())}`}
                </Label>
                <If
                  when={task()}
                  else={
                    <>
                      <Label
                        variant="small"
                        tone="mutedInk"
                        lines={1}
                        style={{ maxWidth: focusTitleMaxWidth }}
                      >
                        {uiText("astrolabeUnlitTitle")}
                      </Label>
                      <Label variant="caption" tone="muted" mono>
                        {uiText("astrolabeUnlitHint", {
                          mag: star().mag.toFixed(2),
                        })}
                      </Label>
                      <If when={props.canCreate}>
                        <Button
                          label={uiText("newTask")}
                          icon="plus"
                          tone="primary"
                          size={control.md}
                          onPress={props.onCreate}
                        />
                      </If>
                    </>
                  }
                >
                  {(t) => (
                    <>
                      <Label
                        variant="small"
                        weight={weight.medium}
                        lines={1}
                        style={{ maxWidth: focusTitleMaxWidth, minWidth: 0 }}
                      >
                        {star().state === "lit"
                          ? uiText("astrolabeLitBy", {
                              number: t().number,
                              title: t().title,
                            })
                          : `#${t().number} ${t().title}`}
                      </Label>
                      <View style={{ ...row, gap: space[4] }}>
                        <If when={rt()}>
                          {(runtime) => (
                            <RuntimeMark runtime={runtime()} size={icon.sm} />
                          )}
                        </If>
                        <Label variant="caption" tone="muted" mono>
                          {`${projectNameOf(t())} · ${executorLabel(t(), host.agentDisplay)}`}
                        </Label>
                      </View>
                      <If when={canApprove()}>
                        <Button
                          label={uiText("astrolabeApproveAndLight")}
                          icon="check"
                          tone="primary"
                          size={control.md}
                          busy={approvingId() === t().id}
                          onPress={() => void approveStar(star())}
                        />
                      </If>
                      <Button
                        label={uiText("dispatchOpenTaskChat")}
                        icon="arrowRight"
                        tone="plain"
                        size={control.md}
                        onPress={() => props.onOpen(t().id)}
                      />
                    </>
                  )}
                </If>
                <Button
                  label={uiText("close")}
                  tooltip={uiText("close")}
                  icon="close"
                  iconOnly
                  tone="ghost"
                  size={control.sm}
                  onPress={() => selectedId.set("")}
                />
              </View>
            </View>
          );
        }}
      </If>
    </View>
  );

  return (
    <View
      testID="task-astrolabe-view"
      style={{ ...grow, backgroundColor: c().canvas }}
    >
      {/* Top Minimal Constellation & Rotation Bar */}
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          paddingHorizontal: space[16],
          paddingVertical: space[8],
          gap: space[8],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().surface,
          flexShrink: 0,
        }}
      >
        <Scroll
          horizontal
          scrollbar={false}
          style={{ flex: 1, minWidth: 0 }}
          contentStyle={{ ...row, gap: space[4] }}
        >
          <View
            testID="astrolabe-filter-all"
            role="button"
            accessibilityLabel={uiText("astrolabeAllSky")}
            accessibilityState={{ selected: filter() === "all" }}
            onPress={() => chooseConstellation("all")}
            focusVisibleStyle={focusRing(c(), "inset")}
            style={{
              ...row,
              height: control.sm,
              paddingHorizontal: space[8],
              borderRadius: radius.pill,
              borderWidth: border.hair,
              borderColor: filter() === "all" ? c().ink : c().border,
              backgroundColor: filter() === "all" ? c().selected : c().canvas,
              cursor: "pointer",
            }}
          >
            <Label
              variant="caption"
              weight={filter() === "all" ? weight.strong : weight.medium}
              tone={filter() === "all" ? "ink" : "mutedInk"}
            >
              {uiText("astrolabeAllSky")}
            </Label>
          </View>
          <Each of={projection().constellations} key={(item) => item.spec.id}>
            {(item) => {
              const chosen = () => filter() === item().spec.id;
              return (
                <View
                  testID={`astrolabe-filter-${item().spec.id}`}
                  role="button"
                  accessibilityLabel={localizedText(
                    item().spec.en,
                    item().spec.zh,
                  )}
                  accessibilityState={{ selected: chosen() }}
                  onPress={() => chooseConstellation(item().spec.id)}
                  focusVisibleStyle={focusRing(c(), "inset")}
                  style={{
                    ...row,
                    height: control.sm,
                    paddingHorizontal: space[8],
                    gap: space[4],
                    borderRadius: radius.pill,
                    borderWidth: border.hair,
                    borderColor: chosen()
                      ? c().ink
                      : item().complete
                        ? c().warningLine
                        : c().border,
                    backgroundColor: chosen() ? c().selected : c().canvas,
                    cursor: "pointer",
                  }}
                >
                  <Label
                    variant="caption"
                    weight={chosen() ? weight.strong : weight.regular}
                    tone={
                      item().complete
                        ? "warning"
                        : chosen()
                          ? "ink"
                          : "mutedInk"
                    }
                  >
                    {localizedText(item().spec.en, item().spec.zh)}
                  </Label>
                  <Label variant="caption" tone="muted" mono>
                    {`${item().lit}/${item().total}`}
                  </Label>
                </View>
              );
            }}
          </Each>
        </Scroll>

        <View style={{ ...row, gap: space[8], flexShrink: 0 }}>
          <If when={!phone()}>
            <Label variant="caption" tone="muted" mono>
              {uiText("astrolabeProgress", {
                lit: projection().litCount,
                total: projection().realStarTotal,
                done: projection().completedConstellations,
                constellations: projection().constellations.length,
              })}
            </Label>
          </If>

          <If when={projection().attentionStars.length > 0}>
            <View
              testID="astrolabe-next-attention"
              role="button"
              accessibilityLabel={uiText("astrolabeAttentionCount", {
                count: projection().attentionStars.length,
              })}
              onPress={jumpToNextAttention}
              focusVisibleStyle={focusRing(c(), "inset")}
              style={{
                ...row,
                height: control.sm,
                paddingHorizontal: space[8],
                gap: space[4],
                borderRadius: radius.pill,
                borderWidth: border.hair,
                borderColor: c().strong,
                backgroundColor: c().canvas,
                cursor: "pointer",
              }}
            >
              <StatusDot color={c().warning} />
              <Label
                variant="caption"
                weight={weight.medium}
                tone="warningInk"
                mono
              >
                {uiText("astrolabeAttentionCount", {
                  count: projection().attentionStars.length,
                })}
              </Label>
            </View>
          </If>

          <View
            style={{
              ...row,
              gap: space[2],
              paddingHorizontal: space[4],
              height: control.sm,
              borderRadius: radius.md,
              borderWidth: border.hair,
              borderColor: c().border,
              backgroundColor: c().canvas,
              backgroundImage: sheen,
            }}
          >
            <Button
              label={uiText("astrolabeRotateLeft")}
              tooltip={uiText("astrolabeRotateLeft")}
              icon="back"
              iconOnly
              tone="ghost"
              size={control.sm}
              onPress={() => nudgeRotation(-stepAngleRad)}
            />
            <Button
              label={uiText(
                autoDrift() ? "astrolabeDriftOn" : "astrolabeDriftOff",
              )}
              tooltip={uiText("astrolabeToggleDrift")}
              tone="ghost"
              size={control.sm}
              onPress={() => {
                autoDrift.set(!autoDrift());
                if (autoDrift()) ensureMotionLoop();
              }}
            />
            <Button
              label={uiText("astrolabeRotateRight")}
              tooltip={uiText("astrolabeRotateRight")}
              icon="right"
              iconOnly
              tone="ghost"
              size={control.sm}
              onPress={() => nudgeRotation(stepAngleRad)}
            />
          </View>

          <If when={!phone()}>
            <Button
              label={uiText("astrolabeResetAngle")}
              tone="plain"
              size={control.sm}
              onPress={() => glideTo(0)}
            />
          </If>
        </View>
      </View>

      {/* Main Content: Full Sky on Desktop/Tablet, Sky + Star List on Phone */}
      <If when={phone()} else={<SkyDome />}>
        <SmoothScroll style={grow}>
          <SkyDome />
          <View
            style={{
              padding: space[12],
              gap: space[8],
              borderTopWidth: border.hair,
              borderColor: c().border,
            }}
          >
            <Each
              of={projection().stars.filter(
                (s) =>
                  Boolean(s.task) &&
                  (filter() === "all" || s.constId === filter()),
              )}
              key={(s) => s.id}
            >
              {(star) => {
                const task = () => star().task!;
                return (
                  <View
                    role="button"
                    accessibilityLabel={uiText("astrolabeStarLabel", {
                      constellation: constellationNameOf(star()),
                      star: starDisplayName(star()),
                      detail: `#${task().number} ${task().title}`,
                    })}
                    onPress={() => props.onOpen(task().id)}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    style={{
                      ...row,
                      minHeight: control.touch,
                      paddingHorizontal: space[12],
                      paddingVertical: space[8],
                      gap: space[8],
                      borderRadius: radius.md,
                      borderWidth: border.hair,
                      borderColor: c().border,
                      backgroundColor: c().surface,
                      cursor: "pointer",
                    }}
                  >
                    <StatusDot
                      color={starToneColor(star().state, c())}
                      running={star().state === "running"}
                      failed={star().state === "failed"}
                    />
                    <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                      <Label variant="small" weight={weight.medium} lines={1}>
                        {`#${task().number} ${task().title}`}
                      </Label>
                      <Label variant="caption" tone="muted" mono lines={1}>
                        {`${constellationNameOf(star())} · ${starDisplayName(star())} · ${statusName(task().status)}`}
                      </Label>
                    </View>
                    <Icon name="right" size={icon.sm} tone="faint" />
                  </View>
                );
              }}
            </Each>
          </View>
        </SmoothScroll>
      </If>
    </View>
  );
}

/**
 * Compact horizontal project filter bar for narrow phone viewports (`< 600`),
 * showing live running/attention status per project above the task list.
 */
export function PhoneSectorStrip(props: {
  projects: ProjectView[];
  tasks: BoardTaskView[];
  selectedProject: string;
  onSelectProject: (id: string) => void;
}) {
  const c = colors();
  const stats = (projectId: string) => {
    const inSec = props.tasks.filter((t) => projectsOf(t).includes(projectId));
    const running = inSec.filter(
      (t) => starStateOfTask(t) === "running",
    ).length;
    const attention = inSec.filter((t) => {
      const st = starStateOfTask(t);
      return st === "review" || st === "failed";
    }).length;
    return { total: inSec.length, running, attention };
  };
  return (
    <View
      testID="phone-sector-strip"
      style={{
        borderBottomWidth: border.hair,
        borderColor: c().border,
        backgroundColor: c().surface,
        paddingVertical: space[8],
        flexShrink: 0,
      }}
    >
      <Scroll
        horizontal
        scrollbar={false}
        contentStyle={{
          ...row,
          paddingHorizontal: space[12],
          gap: space[8],
        }}
      >
        <Each of={props.projects} key={(p) => p.id}>
          {(proj) => {
            const st = () => stats(proj().id);
            const chosen = () => props.selectedProject === proj().id;
            return (
              <View
                role="button"
                accessibilityLabel={uiText("dispatchLocateSector", {
                  name: proj().name,
                })}
                accessibilityState={{ selected: chosen() }}
                onPress={() => props.onSelectProject(proj().id)}
                focusVisibleStyle={focusRing(c(), "inset")}
                style={{
                  ...row,
                  height: control.md,
                  paddingHorizontal: space[8],
                  gap: space[4],
                  borderRadius: radius.pill,
                  borderWidth: border.hair,
                  borderColor: chosen() ? c().ink : c().border,
                  backgroundColor: chosen() ? c().selected : c().canvas,
                  cursor: "pointer",
                }}
              >
                <StatusDot
                  color={
                    st().attention > 0
                      ? c().warning
                      : st().running > 0
                        ? c().blue
                        : c().faint
                  }
                  running={st().running > 0}
                />
                <Label
                  variant="caption"
                  weight={chosen() ? weight.strong : weight.medium}
                  tone={chosen() ? "ink" : "mutedInk"}
                >
                  {proj().name}
                </Label>
                <Label variant="caption" tone="muted" mono>
                  {String(st().total)}
                </Label>
              </View>
            );
          }}
        </Each>
      </Scroll>
    </View>
  );
}
