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
import { colors, focusRing, grow, Label, row } from "../components";
import { hoverFade, motion } from "../components/motion";
import { RuntimeMark } from "../components/runtime-mark";
import { avatar, radius, space, weight } from "../components/tokens";
import {
  describeLeaderTaskState,
  type ClassifiedLeaderTask,
} from "../pages/chat/leader-tasks-model";
import { taskExecutorRuntime } from "../pages/tasks/facts";
import { projectNames } from "../pages/tasks/overview-model";
import { useHost } from "../services/host";
import { runtimeName } from "../services/machine-refusal";
import { createStoredSignal } from "../services/stored";
import { hint } from "../ui";

export const pixelOffice = createStoredSignal<boolean>({
  key: "yuki.tasks.pixelOffice",
  initial: false,
  parse: (value) => value === "true",
});

const seatWidth = 184;
const compactSeatWidth = 144;
const deskHeight = 180;

// A four-point pixel grid. Keep the shirt number native text so wider numbers
// can expand the shirt without stretching the face or clipping the digits.
function face(ink: string, paper: string) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 32">
    <path fill="${ink}" d="M8 0h32v4h4v4h4v20h-4v4H4v-4H0V8h4V4h4z"/>
    <path fill="${paper}" d="M8 12h32v4h4v8h-4v4H8v-4H4v-8h4z"/>
    <path fill="${ink}" d="M16 16h4v8h-4zM28 16h4v8h-4z"/>
  </svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function PixelPerson(props: { entry: ClassifiedLeaderTask }) {
  const c = colors();
  const raised = () => props.entry.group === "attention";
  const ink = () => (props.entry.group === "queued" ? c().muted : c().ink);
  const leg = createMotion();
  effect(() => {
    if (
      props.entry.group !== "running" ||
      reduceMotion() ||
      lifecycle() === "background"
    )
      return;
    void leg.play({
      keyframes: { translateY: [0, -space[4], 0] },
      duration: motion.spin,
      iterations: "infinite",
      easing: "linear",
    });
    cleanup(() => {
      leg.stop();
      leg.reset();
    });
  });
  return (
    <View accessibilityElementsHidden style={{ alignItems: "center" }}>
      <Image
        src={face(ink(), c().canvas)}
        fadeDuration={0}
        style={{ width: space[48], height: space[32] }}
      />
      <View style={{ ...row, gap: space[2] }}>
        <View
          style={{
            width: space[8],
            height: space[16],
            backgroundColor: ink(),
            marginLeft: space[8],
          }}
        />
        <View
          style={{
            minWidth: space[40],
            paddingHorizontal: space[4],
            height: space[24],
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: ink(),
          }}
        >
          <Label mono variant="small" weight={weight.strong} tone="canvas">
            {String(props.entry.task.number)}
          </Label>
        </View>
        <If
          when={raised()}
          else={
            <View
              style={{
                width: space[8],
                height: space[16],
                marginRight: space[8],
                backgroundColor: ink(),
              }}
            />
          }
        >
          <View
            testID={`pixel-hand-${props.entry.task.id}`}
            style={{
              width: space[16],
              height: space[24],
              bottom: space[16],
              borderRightWidth: space[8],
              borderBottomWidth: space[8],
              borderColor:
                props.entry.kind === "failed" ? c().red : c().warning,
            }}
          />
        </If>
      </View>
      <View style={{ ...row, gap: space[8] }}>
        <View
          style={{ width: space[12], height: space[8], backgroundColor: ink() }}
        />
        <View
          style={{
            width: space[12],
            height: space[8],
            backgroundColor: ink(),
            ...leg.style,
          }}
        />
      </View>
    </View>
  );
}

function Seat(props: {
  entry: ClassifiedLeaderTask;
  columns: number;
  names: ReadonlyMap<string, string>;
  onOpen: (id: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const task = () => props.entry.task;
  const runtime = computed(() =>
    taskExecutorRuntime(task(), host.agentDisplay),
  );
  const state = computed(() =>
    describeLeaderTaskState(props.entry, {
      agent: host.agent,
      machineName: host.names.machine,
    }),
  );
  const full = () => {
    const id = runtime();
    return [
      `#${task().number}`,
      task().title,
      projectNames(task(), props.names),
      id && runtimeName(id),
      state().meaning,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  return (
    <View
      testID={`pixel-task-${task().id}`}
      role="button"
      accessibilityLabel={full()}
      tooltip={hint(full(), c)}
      onPress={() => props.onOpen(task().id)}
      hoverStyle={{ backgroundColor: c().selectedSoft }}
      activeStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        width: `${100 / props.columns}%`,
        height: deskHeight,
        alignItems: "center",
        paddingTop: space[12],
        paddingHorizontal: space[8],
        borderRadius: radius.md,
        cursor: "pointer",
        ...hoverFade(),
      }}
    >
      <View style={{ height: avatar.md, marginBottom: space[4] }}>
        <If when={runtime()}>
          {(id) => (
            <RuntimeMark
              runtime={id()}
              size={avatar.md}
              testID={`pixel-runtime-${task().id}-${id()}`}
            />
          )}
        </If>
      </View>
      <PixelPerson entry={props.entry} />
      <Label
        variant="small"
        lines={2}
        style={{ width: "100%", textAlign: "center", marginTop: space[8] }}
      >
        {task().title}
      </Label>
      <Label
        variant="caption"
        lines={1}
        tone={props.entry.kind === "failed" ? "red" : "mutedInk"}
        style={{ maxWidth: "100%" }}
      >
        {props.entry.group === "running"
          ? state().meaning
          : (state().inlineLabel ?? state().meaning)}
      </Label>
    </View>
  );
}

type Line = {
  key: string;
  seats: ClassifiedLeaderTask[];
  record?: ClassifiedLeaderTask;
};

/** Preserve the overview's result order and keep history in its compact, searchable rows. */
function officeLines(
  entries: ClassifiedLeaderTask[],
  columns: number,
  recordHeight: number,
) {
  let height = 0;
  const lines: Line[] = [];
  for (const entry of entries) {
    const last = lines.at(-1);
    if (entry.archived || entry.group === "history") {
      height += recordHeight;
      lines.push({ key: `record:${entry.task.id}`, seats: [], record: entry });
    } else if (last && !last.record && last.seats.length < columns) {
      last.seats.push(entry);
    } else {
      height += deskHeight;
      lines.push({ key: `desk:${entry.task.id}`, seats: [entry] });
    }
  }
  return {
    lines,
    estimate: lines.length ? Math.round(height / lines.length) : deskHeight,
  };
}

export function PixelOffice(props: {
  entries: ClassifiedLeaderTask[];
  names: ReadonlyMap<string, string>;
  onOpen: (id: string) => void;
  recordHeight: number;
  listRef: (node: ListRef) => void;
  renderRecord: (entry: () => ClassifiedLeaderTask) => JSX.Element;
}) {
  const columns = signal(0);
  const office = computed(() =>
    officeLines(props.entries, columns(), props.recordHeight),
  );
  return (
    <View
      style={grow}
      onLayout={({ bounds }) =>
        columns.set(
          Math.max(
            bounds.size.width >= compactSeatWidth * 2 ? 2 : 1,
            Math.floor(bounds.size.width / seatWidth),
          ),
        )
      }
    >
      <If when={columns() > 0}>
        <List
          style={grow}
          testID="pixel-office"
          ref={props.listRef}
          each={office().lines}
          keyExtractor={(line) => line.key}
          estimatedItemSize={office().estimate}
        >
          {(line) => (
            <If
              when={line().record}
              else={
                <View style={row}>
                  <Each of={line().seats} key={(entry) => entry.task.id}>
                    {(entry) => (
                      <Seat
                        entry={entry()}
                        columns={columns()}
                        names={props.names}
                        onOpen={props.onOpen}
                      />
                    )}
                  </Each>
                </View>
              }
            >
              {(record) => props.renderRecord(record)}
            </If>
          )}
        </List>
      </If>
    </View>
  );
}
