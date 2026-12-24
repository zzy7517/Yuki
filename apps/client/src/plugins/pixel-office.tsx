import {
  cleanup,
  computed,
  createMotion,
  effect,
  lifecycle,
  List,
  reduceMotion,
  signal,
  View,
  type JSX,
  type ListRef,
} from "nsh";
import { colors, focusRing, grow, Icon, Label, row } from "../components";
import { hoverFade, motion } from "../components/motion";
import { RuntimeMark, runtimeHasMark } from "../components/runtime-mark";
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

const tableWidth = 116;

// The runtime mark is the head. A missing brand gets no invented identity.
function WorkerHead(props: { runtime: string | undefined; taskId: string }) {
  const mark = () =>
    props.runtime && runtimeHasMark(props.runtime) ? props.runtime : undefined;
  return (
    <View
      style={{
        width: avatar.xl,
        height: avatar.xl,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      <If
        when={mark()}
        else={
          <Icon
            name="terminal"
            tone="muted"
            size={avatar.lg}
            testID={`pixel-unbranded-${props.taskId}`}
          />
        }
      >
        {(id) => (
          <RuntimeMark
            runtime={id()}
            size={avatar.xl}
            testID={`pixel-runtime-${props.taskId}-${id()}`}
          />
        )}
      </If>
    </View>
  );
}

function Workstation(props: {
  entry: ClassifiedLeaderTask;
  runtime: string | undefined;
}) {
  const c = colors();
  const raised = () => props.entry.group === "attention";
  const working = () => props.entry.group === "running";
  const ink = () => (props.entry.group === "queued" ? c().muted : c().ink);
  const hand = createMotion();
  effect(() => {
    if (!working() || reduceMotion() || lifecycle() === "background") return;
    void hand.play({
      keyframes: { translateY: [0, -space[4], 0] },
      duration: motion.spin,
      iterations: "infinite",
      easing: "linear",
    });
    cleanup(() => {
      hand.stop();
      hand.reset();
    });
  });
  return (
    <View accessibilityElementsHidden style={{ alignItems: "center" }}>
      <View style={{ ...row, alignItems: "flex-end", gap: space[4] }}>
        <View style={{ alignItems: "center" }}>
          <WorkerHead runtime={props.runtime} taskId={props.entry.task.id} />
          <View style={{ ...row, gap: space[2] }}>
            <If
              when={raised()}
              else={
                <View
                  style={{
                    width: space[8],
                    height: space[16],
                    marginLeft: space[8],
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
                  borderLeftWidth: space[8],
                  borderBottomWidth: space[8],
                  borderColor:
                    props.entry.kind === "failed" ? c().red : c().warning,
                }}
              />
            </If>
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
            <View
              style={{
                width: space[16],
                height: space[16],
                borderLeftWidth: space[8],
                borderBottomWidth: space[8],
                borderColor: ink(),
                ...hand.style,
              }}
            />
          </View>
        </View>
        <View style={{ alignItems: "center" }}>
          <View
            style={{
              width: space[32],
              height: space[24],
              borderWidth: space[4],
              borderColor: c().mutedInk,
              justifyContent: "center",
              paddingHorizontal: space[4],
              gap: space[2],
            }}
          >
            <If when={working()}>
              <View
                style={{
                  width: space[16],
                  height: space[2],
                  backgroundColor: c().blue,
                }}
              />
              <View
                style={{
                  width: space[8],
                  height: space[2],
                  backgroundColor: c().blue,
                }}
              />
            </If>
          </View>
          <View
            style={{
              width: space[4],
              height: space[4],
              backgroundColor: c().mutedInk,
            }}
          />
          <View
            style={{
              width: space[16],
              height: space[2],
              backgroundColor: c().mutedInk,
            }}
          />
        </View>
      </View>
      <View
        testID={`pixel-desk-${props.entry.task.id}`}
        style={{
          width: tableWidth,
          height: space[4],
          backgroundColor: c().ink,
        }}
      />
      <View
        style={{
          width: tableWidth - space[16],
          height: space[20],
          borderLeftWidth: space[4],
          borderRightWidth: space[4],
          borderColor: c().mutedInk,
          ...row,
          alignItems: "flex-start",
          paddingLeft: space[12],
          gap: space[8],
        }}
      >
        <View
          style={{
            width: space[12],
            height: space[12],
            backgroundColor: ink(),
          }}
        />
        <View
          style={{
            width: space[12],
            height: space[12],
            backgroundColor: ink(),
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
      <Workstation entry={props.entry} runtime={runtime()} />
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
