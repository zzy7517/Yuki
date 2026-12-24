import {
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  lifecycle,
  List,
  reduceMotion,
  signal,
  View,
  type JSX,
  type ListRef,
} from "nsh";
import top from "../../assets/office-top.png";
import side from "../../assets/office-side.png";
import raised from "../../assets/worker-raise.png";
import resting from "../../assets/worker-rest.png";
import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
} from "../components";
import { motion } from "../components/motion";
import { RuntimeMark, runtimeHasMark } from "../components/runtime-mark";
import { linearStatusSvg } from "../components/status-dot";
import {
  avatar,
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../components/tokens";
import { uiText } from "../i18n";
import {
  describeLeaderTaskState,
  linearKindOf,
  type ClassifiedLeaderTask,
} from "../pages/chat/leader-tasks-model";
import { taskExecutorRuntime } from "../pages/tasks/facts";
import { projectNames } from "../pages/tasks/overview-model";
import { useHost } from "../services/host";
import { runtimeName } from "../services/machine-refusal";
import { createStoredSignal } from "../services/stored";
import { hint } from "../ui";
import { createRovingFocus } from "../ui/behaviors";

export const pixelOffice = createStoredSignal<boolean>({
  key: "yuki.tasks.pixelOffice",
  initial: false,
  parse: (value) => value === "true",
});

// Projected floor positions in the two 1120 × 1000 renders. The first two
// positions are at the monitors. Movement stays within each free patch of floor.
const topSpots = [
  [296, 465],
  [770, 465],
  [411, 729],
  [895, 754],
  [505, 420],
  [634, 914],
  [214, 878],
  [978, 443],
  [634, 659],
] as const;
const sideSpots = [
  [408, 490],
  [780, 546],
  [400, 755],
  [780, 824],
  [596, 431],
  [594, 923],
  [210, 688],
  [965, 640],
  [592, 677],
] as const;
// In a narrow pane leave the aisle free for the 44-point touch targets.
const smallTop = [
  [296, 440],
  [770, 440],
  [354, 847],
  [797, 847],
] as const;
const smallSide = [
  [359, 435],
  [785, 500],
  [330, 823],
  [726, 889],
] as const;
const aspect = 1120 / 1000;
const railWidth = 72;
const resultsWidth = "42%";
const wideOffice = 800;
const indexHeight = 60;
const tinyRoom = 208;
const smallRoom = 360;
const fullRoom = 480;
const workerWidth = 80;
const walkDuration = 6400;

type OfficeProps = {
  entries: ClassifiedLeaderTask[];
  names: ReadonlyMap<string, string>;
  selected?: string | undefined;
  hidden: boolean;
  onOpen: (id: string) => void;
  onRecord: (id: string) => void;
  onExpand?: (() => void) | undefined;
  recordHeight: number;
  listRef: (node: ListRef) => void;
  renderRecord: (entry: () => ClassifiedLeaderTask) => JSX.Element;
};

function workerDescription(
  entry: () => ClassifiedLeaderTask,
  names: () => ReadonlyMap<string, string>,
) {
  const host = useHost();
  const task = () => entry().task;
  const runtime = computed(() =>
    taskExecutorRuntime(task(), host.agentDisplay),
  );
  const label = computed(() => {
    const id = runtime();
    const state = describeLeaderTaskState(entry(), {
      agent: host.agent,
      machineName: host.names.machine,
    });
    return [
      `#${task().number}`,
      task().title,
      projectNames(task(), names()),
      id && runtimeName(id),
      state.meaning,
    ]
      .filter(Boolean)
      .join(" · ");
  });
  return { task, runtime, label };
}

function Head(props: {
  runtime: string | undefined;
  size: number;
  id?: string;
}) {
  const mark = () =>
    props.runtime && runtimeHasMark(props.runtime) ? props.runtime : undefined;
  return (
    <If
      when={mark()}
      else={
        <Icon
          name="terminal"
          tone="ink"
          size={props.size}
          testID={props.id ? `pixel-unbranded-${props.id}` : undefined}
        />
      }
    >
      {(id) => (
        <RuntimeMark
          runtime={id()}
          size={props.size}
          testID={props.id ? `pixel-runtime-${props.id}-${id()}` : undefined}
        />
      )}
    </If>
  );
}

function StateMark(props: { entry: ClassifiedLeaderTask }) {
  const c = colors();
  const color = () =>
    props.entry.kind === "done"
      ? c().green
      : props.entry.kind === "failed"
        ? c().red
        : props.entry.group === "attention"
          ? c().warning
          : props.entry.group === "running"
            ? c().blue
            : c().muted;
  return (
    <Image
      accessibilityElementsHidden
      fadeDuration={0}
      src={linearStatusSvg(
        props.entry.kind === "blocked_decision"
          ? "question"
          : linearKindOf(props.entry.kind),
        color(),
      )}
      style={{ width: icon.md, height: icon.md }}
    />
  );
}

function Worker(props: {
  entry: ClassifiedLeaderTask;
  office: OfficeProps;
  width: number;
  slot: number;
  angled: boolean;
  paused: boolean;
  focus: ReturnType<typeof createRovingFocus<string>>;
}) {
  const c = colors();
  const { task, runtime, label } = workerDescription(
    () => props.entry,
    () => props.office.names,
  );
  const selected = () => task().id === props.office.selected;
  const spot = () => {
    const spots =
      props.width < smallRoom
        ? props.angled
          ? smallSide
          : smallTop
        : props.angled
          ? sideSpots
          : topSpots;
    return spots[props.slot] ?? spots[0];
  };
  const width = () =>
    Math.min(workerWidth, Math.max(control.touch, Math.round(props.width / 8)));
  const head = () =>
    width() >= space[64]
      ? avatar.xl
      : width() >= space[48]
        ? avatar.lg
        : avatar.md;
  const body = () => Math.round(width() * 0.9);
  const attention = () => props.entry.group === "attention";
  const travel = createMotion();
  effect(() => {
    if (
      props.paused ||
      props.width < smallRoom ||
      selected() ||
      attention() ||
      reduceMotion() ||
      lifecycle() === "background"
    )
      return;
    const running = props.entry.group === "running";
    const step = props.width < fullRoom || props.angled ? space[4] : space[8];
    const dx = props.slot % 2 === 0 ? step : -step;
    void travel.play(
      running
        ? {
            keyframes: { translateY: [0, -space[2], 0] },
            duration: motion.spin,
            iterations: "infinite",
            easing: "linear",
          }
        : {
            keyframes: {
              translateX: [0, 0, dx, dx, 0, -dx, -dx, 0],
              translateY: [0, 0, -step, 0, 0, step, step, 0],
            },
            duration: walkDuration + (task().number % 5) * motion.spin,
            iterations: "infinite",
            easing: "linear",
          },
    );
    cleanup(() => {
      travel.stop();
      travel.reset();
    });
  });
  return (
    <View
      testID={`pixel-task-${task().id}`}
      role="button"
      accessibilityLabel={label()}
      tooltip={hint(`#${task().number} · ${task().title}`, c)}
      ref={(node) => props.focus.register(task().id, node)}
      focusable={props.focus.isTabStop(task().id)}
      accessibilityState={{ selected: selected() }}
      onPress={() => {
        props.focus.focusId(task().id);
        props.office.onOpen(task().id);
      }}
      hoverStyle={{ backgroundColor: c().selectedSoft }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        position: "absolute",
        left: Math.round((spot()[0] * props.width) / 1120 - width() / 2),
        top: Math.round(
          (spot()[1] * props.width) / 1120 - head() - body() + space[8],
        ),
        width: width(),
        height: head() + body(),
        cursor: "pointer",
        alignItems: "center",
        borderRadius: radius.sm,
        ...travel.style,
      }}
    >
      <View
        accessibilityElementsHidden
        style={{
          width: head(),
          height: head(),
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: c().canvas,
          borderRadius: radius.md,
          zIndex: 1,
        }}
      >
        <Head id={task().id} runtime={runtime()} size={head()} />
      </View>
      <View
        accessibilityElementsHidden
        testID={attention() ? `pixel-hand-${task().id}` : undefined}
        style={{
          width: width(),
          height: body(),
          marginTop: -space[4],
          alignItems: "center",
        }}
      >
        <Image
          fadeDuration={0}
          src={attention() ? raised : resting}
          style={{ position: "absolute", width: width(), height: body() }}
        />
        <View
          style={{
            marginTop: Math.round(body() * 0.32),
            paddingHorizontal: space[2],
            backgroundColor: c().button,
            borderRadius: radius.sm,
          }}
        >
          <Label
            mono
            lines={1}
            variant="caption"
            weight={weight.strong}
            tone="buttonInk"
          >
            {String(task().number)}
          </Label>
        </View>
      </View>
      <View
        accessibilityElementsHidden
        style={{
          position: "absolute",
          right: 0,
          top: 0,
          padding: space[1],
          borderRadius: radius.pill,
          backgroundColor: c().canvas,
          zIndex: 1,
        }}
      >
        <StateMark entry={props.entry} />
      </View>
      <If when={selected()}>
        <View
          testID="pixel-selected"
          style={{
            position: "absolute",
            bottom: 0,
            width: width(),
            height: space[16],
            borderRadius: radius.pill,
            borderColor: c().canvas,
            borderWidth: border.thick,
          }}
        />
      </If>
    </View>
  );
}

function IndexItem(props: {
  entry: ClassifiedLeaderTask;
  office: OfficeProps;
}) {
  const c = colors();
  const { task, runtime, label } = workerDescription(
    () => props.entry,
    () => props.office.names,
  );
  const selected = () => props.office.selected === task().id;
  return (
    <View
      testID={`pixel-index-${task().id}`}
      role="button"
      accessibilityLabel={label()}
      accessibilityState={{ selected: selected() }}
      tooltip={hint(label(), c)}
      onPress={() =>
        props.entry.archived || props.entry.group === "history"
          ? props.office.onRecord(task().id)
          : props.office.onOpen(task().id)
      }
      focusVisibleStyle={focusRing(c(), "inset")}
      hoverStyle={{ backgroundColor: c().selectedSoft }}
      style={{
        height: indexHeight,
        alignItems: "center",
        justifyContent: "center",
        gap: space[2],
        borderRadius: radius.md,
        cursor: "pointer",
        backgroundColor: selected() ? c().selected : undefined,
      }}
    >
      <View style={{ ...row, gap: space[4] }}>
        <Head runtime={runtime()} size={avatar.md} />
        <StateMark entry={props.entry} />
      </View>
      <Label
        mono
        lines={1}
        variant="caption"
        weight={selected() ? weight.strong : weight.medium}
      >{`#${task().number}`}</Label>
    </View>
  );
}

function OfficeScene(props: {
  office: OfficeProps;
  active: ClassifiedLeaderTask[];
}) {
  const angled = signal(false);
  const paused = signal(false);
  const width = signal(0);
  const visible = computed(() => {
    // Bring a selection outside the first room into view without constructing
    // a scene for every record on a large board.
    const capacity =
      width() < tinyRoom
        ? 2
        : width() < smallRoom
          ? 4
          : width() < fullRoom
            ? 6
            : topSpots.length;
    const index = props.active.findIndex(
      (entry) => entry.task.id === props.office.selected,
    );
    const start = Math.floor(Math.max(0, index) / capacity) * capacity;
    const page = props.active.slice(start, start + capacity);
    return width() < smallRoom
      ? page
      : page.sort(
          (a, b) =>
            Number(b.group === "running") - Number(a.group === "running"),
        );
  });
  const focus = createRovingFocus({
    items: () => visible().map((entry) => ({ id: entry.task.id })),
  });
  return (
    <View style={grow}>
      <View
        style={{ ...grow, alignItems: "center", justifyContent: "center" }}
        onLayout={({ bounds }) =>
          width.set(
            Math.floor(
              Math.min(bounds.size.width, bounds.size.height * aspect),
            ),
          )
        }
      >
        <If when={width() > 0}>
          <View
            testID="pixel-room"
            captureKeys={focus.captureKeys}
            onKeyDown={focus.onKeyDown}
            style={{ width: width(), height: Math.round(width() / aspect) }}
          >
            <Image
              src={angled() ? side : top}
              accessibilityElementsHidden
              fadeDuration={0}
              style={{ width: width(), height: Math.round(width() / aspect) }}
            />
            <Each of={visible()} key={(entry) => entry.task.id}>
              {(entry, i) => (
                <Worker
                  entry={entry()}
                  office={props.office}
                  slot={i()}
                  width={width()}
                  angled={angled()}
                  paused={paused() || props.office.hidden}
                  focus={focus}
                />
              )}
            </Each>
          </View>
        </If>
      </View>
      <View style={{ ...row, justifyContent: "center", flexShrink: 0 }}>
        <Button
          tone="ghost"
          size={control.lg}
          testID="office-camera"
          label={uiText(angled() ? "officeTop" : "officeSide")}
          onPress={() => angled.set(!angled())}
        />
        <If when={!reduceMotion() && width() >= smallRoom}>
          <Button
            tone="ghost"
            size={control.lg}
            label={uiText(paused() ? "officeResume" : "officePause")}
            onPress={() => paused.set(!paused())}
          />
        </If>
        <If when={props.office.selected}>
          <Button
            tone="ghost"
            size={control.lg}
            label={uiText("officeExpand")}
            onPress={() => props.office.onExpand?.()}
          />
        </If>
      </View>
    </View>
  );
}

export function PixelOffice(props: OfficeProps) {
  const size = signal({ width: 0, height: 0 });
  const active = computed(() =>
    props.entries.filter(
      (entry) => !entry.archived && entry.group !== "history",
    ),
  );
  const rail = () => !!props.selected && active().length > 0;
  const across = () => rail() || size().width >= wideOffice;
  const selectedIndex = computed(() =>
    props.selected
      ? props.entries.findIndex((entry) => entry.task.id === props.selected)
      : -1,
  );
  let indexList: ListRef | undefined;
  effect(() => {
    const index = selectedIndex();
    if (rail() && index >= 0)
      indexList?.scrollToIndex({ index, viewPosition: 0.5, animated: false });
  });
  return (
    <View
      testID="pixel-office"
      style={{
        ...grow,
        flexDirection: across() ? "row" : "column",
        gap: space[8],
      }}
      onLayout={({ bounds }) => size.set(bounds.size)}
    >
      <If when={active().length > 0}>
        <View
          style={across() ? grow : { height: Math.floor(size().height * 0.59) }}
        >
          <OfficeScene office={props} active={active()} />
        </View>
      </If>
      <If
        when={rail()}
        else={
          <List
            style={across() && active().length ? { width: resultsWidth } : grow}
            testID="pixel-results"
            each={props.entries}
            keyExtractor={(entry) => entry.task.id}
            ref={props.listRef}
            estimatedItemSize={props.recordHeight}
            maintainVisibleContentPosition={{}}
          >
            {props.renderRecord}
          </List>
        }
      >
        <List
          style={{ width: railWidth }}
          testID="pixel-index"
          each={props.entries}
          keyExtractor={(entry) => entry.task.id}
          ref={(node) => {
            indexList = node;
            props.listRef(node);
          }}
          estimatedItemSize={indexHeight}
          maintainVisibleContentPosition={{}}
        >
          {(entry) => <IndexItem entry={entry()} office={props} />}
        </List>
      </If>
    </View>
  );
}
