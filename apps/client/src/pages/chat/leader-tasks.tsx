import type { BoardTaskView, InboxItemView } from "@yuki/client-contracts";
import type { MotionSpec } from "nsh";
import {
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  reduceMotion,
  signal,
  View,
} from "nsh";
import { Caption, colors, Label, row } from "../../components";
import { motion } from "../../components/motion";
import { runtimeHasMark, RuntimeMark } from "../../components/runtime-mark";
import { border, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import { Disclosure, Tooltip } from "../../ui";
import { createPressable } from "../../ui/behaviors";
import { taskExecutorRuntime } from "../tasks/facts";
import {
  type ClassifiedLeaderTask,
  describeLeaderTaskState,
  formatLeaderTaskTime,
  partitionLeaderTasks,
} from "./leader-tasks-model";
import { SectionHeading, ViewAll } from "./section-heading";

const tooltipMaxWidth = 320;

const spinSpec: MotionSpec = {
  keyframes: { rotate: [0, 360] },
  duration: motion.spin,
  easing: "linear",
};

/** Small eye glyph for tasks waiting on review (icon-only in the rail; meaning via tooltip/SR). */
function ReviewEye(props: { testID?: string }) {
  const c = colors();
  const src = () =>
    `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">` +
        `<path d="M1.4 8C3.1 4.7 5.4 3.2 8 3.2s4.9 1.5 6.6 4.8C12.9 11.3 10.6 12.8 8 12.8S3.1 11.3 1.4 8Z" fill="none" stroke="${c().warning}" stroke-width="1.5" stroke-linejoin="round"/>` +
        `<circle cx="8" cy="8" r="2.2" fill="${c().warning}"/>` +
        `</svg>`,
    )}`;
  return (
    <Image
      testID={props.testID}
      src={src()}
      fadeDuration={0}
      accessibilityElementsHidden
      style={{ width: icon.sm, height: icon.sm, flexShrink: 0 }}
    />
  );
}

/** Small progress ring for actively executing tasks (turns when motion is allowed, still otherwise). */
function RunningRing(props: { testID?: string }) {
  const c = colors();
  const spin = createMotion();
  effect(() => {
    if (reduceMotion()) {
      spin.stop();
      spin.reset();
      return;
    }
    void spin.play({ ...spinSpec, iterations: "infinite" });
  });
  cleanup(() => spin.stop());
  const src = () =>
    `data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">` +
        `<circle cx="8" cy="8" r="6" fill="none" stroke="${c().blue}" stroke-opacity="0.24" stroke-width="1.8"/>` +
        `<path d="M8 2a6 6 0 1 1-6 6" fill="none" stroke="${c().blue}" stroke-width="1.8" stroke-linecap="round"/>` +
        `</svg>`,
    )}`;
  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      style={{
        width: icon.sm,
        height: icon.sm,
        flexShrink: 0,
        ...spin.style,
      }}
    >
      <Image
        src={src()}
        fadeDuration={0}
        style={{ width: icon.sm, height: icon.sm }}
      />
    </View>
  );
}

function GroupHeading(props: {
  id: string;
  label: string;
  count: number;
  separated?: boolean;
}) {
  const c = colors();
  return (
    <View
      testID={`leader-tasks-group-${props.id}`}
      style={{
        ...row,
        justifyContent: "space-between",
        paddingHorizontal: space[12],
        paddingTop: space[12],
        paddingBottom: space[4],
        ...(props.separated
          ? { borderTopWidth: border.hair, borderColor: c().border }
          : {}),
      }}
    >
      <Caption text={`${props.label} ${props.count}`} />
    </View>
  );
}

export function LeaderTasks(props: {
  id: string;
  onTask: (id: string) => void;
  onOpenOverview?: (() => void) | undefined;
}) {
  const host = useHost();
  const c = colors();
  const now = signal(Date.now());
  const tick = setInterval(() => now.set(Date.now()), 60_000);
  cleanup(() => clearInterval(tick));

  const partitions = computed(() =>
    partitionLeaderTasks({
      tasks: host.tasks(),
      archived: host.list<BoardTaskView>("tasks", "archived"),
      conversationId: props.id,
      inboxItems: host.list<InboxItemView>("inbox", "items"),
      pendingInteractions: host.pending(),
    }),
  );

  const projects = computed(
    () =>
      new Map([
        ...host.deletedProjects().map((p) => [p.id, p.name] as const),
        ...host.projects().map((p) => [p.id, p.name] as const),
      ]),
  );

  const hasLive = () =>
    partitions().attention.length > 0 || partitions().open.length > 0;
  const hasFooter = () =>
    partitions().history.length > 0 || partitions().archived.length > 0;

  return (
    <View testID="leader-tasks">
      <SectionHeading
        label={uiText("chatTasksLabel")}
        count={partitions().total}
      >
        <If when={props.onOpenOverview}>
          {(openOverview) => (
            <ViewAll
              label={uiText("openTaskOverview")}
              onPress={openOverview()}
            />
          )}
        </If>
      </SectionHeading>
      <If when={!partitions().total && !partitions().archived.length}>
        <Label variant="small" tone="muted" style={{ padding: space[12] }}>
          {uiText("noTasksInThisGroupYet")}
        </Label>
      </If>
      <If when={partitions().attention.length}>
        <GroupHeading
          id="attention"
          label={uiText("leaderTasksGroupAttention")}
          count={partitions().attention.length}
        />
        <Rows entries={partitions().attention} />
      </If>
      <If when={partitions().open.length}>
        <GroupHeading
          id="open"
          label={uiText("leaderTasksGroupOpen")}
          count={partitions().open.length}
          separated={partitions().attention.length > 0}
        />
        <Rows entries={partitions().open} />
      </If>
      <If when={!hasLive() && hasFooter()}>
        <Label
          variant="small"
          tone="muted"
          style={{ paddingHorizontal: space[12], paddingVertical: space[12] }}
        >
          {uiText("leaderTasksNoOpen")}
        </Label>
      </If>
      <If when={hasFooter()}>
        <View
          style={{
            ...(hasLive()
              ? { borderTopWidth: border.hair, borderColor: c().border }
              : {}),
            paddingTop: hasLive() ? space[4] : 0,
            paddingBottom: space[8],
          }}
        >
          <If when={partitions().history.length}>
            <Disclosure.Root>
              <Disclosure.Trigger
                label={uiText("leaderTasksGroupHistory", {
                  count: partitions().history.length,
                })}
                style={{
                  paddingHorizontal: space[12],
                  paddingVertical: space[8],
                }}
              />
              <Disclosure.Content>
                <Rows entries={partitions().history} muted />
              </Disclosure.Content>
            </Disclosure.Root>
          </If>
          <If when={partitions().archived.length}>
            <Disclosure.Root>
              <Disclosure.Trigger
                label={uiText("archived", {
                  length: partitions().archived.length,
                })}
                style={{
                  paddingHorizontal: space[12],
                  paddingVertical: space[8],
                }}
              />
              <Disclosure.Content>
                <Rows entries={partitions().archived} muted />
              </Disclosure.Content>
            </Disclosure.Root>
          </If>
        </View>
      </If>
    </View>
  );

  function Rows(propsRows: {
    entries: ClassifiedLeaderTask[];
    muted?: boolean;
  }) {
    return (
      <Each of={propsRows.entries} key={(entry) => entry.task.id}>
        {(entry) => {
          const task = () => entry().task;
          const runtime = computed(() => {
            const id = taskExecutorRuntime(task(), host.agentDisplay);
            return id && runtimeHasMark(id) ? id : undefined;
          });
          const state = computed(() =>
            describeLeaderTaskState(entry(), {
              agent: host.agent,
              machineName: host.names.machine,
            }),
          );
          const time = computed(() => formatLeaderTaskTime(entry(), now()));
          const detail = () =>
            [`#${task().number}`, projects().get(task().projectId ?? "")]
              .filter(Boolean)
              .join(" · ");
          const fullLabel = () =>
            [
              task().title,
              state().meaning,
              detail(),
              runtimeName(runtime() ?? ""),
              time().label,
            ]
              .filter(Boolean)
              .join(" · ");
          const tooltipMeta = () =>
            [
              state().meaning,
              detail(),
              runtimeName(runtime() ?? ""),
              time().label,
            ]
              .filter(Boolean)
              .join(" · ");
          const press = createPressable({
            label: fullLabel,
            focusRingKind: "inset",
            hoverBackground: () => c().selectedSoft,
            onPress: () => props.onTask(task().id),
          });
          return (
            <View
              testID={`leader-task-row-${task().id}`}
              role="button"
              accessibilityLabel={fullLabel()}
              accessibilityState={press.accessibilityState()}
              onMouseEnter={press.onMouseEnter}
              onMouseLeave={press.onMouseLeave}
              onPress={press.press}
              hoverStyle={press.hoverStyle()}
              focusVisibleStyle={press.focusVisibleStyle()}
              tooltip={
                <Tooltip
                  delay={300}
                  placement="top"
                  align="start"
                  offset={space[4]}
                  margin={space[8]}
                  style={{ maxWidth: tooltipMaxWidth, gap: space[4] }}
                >
                  <Label variant="small" weight={weight.medium}>
                    {task().title}
                  </Label>
                  <Label variant="caption" tone="muted">
                    {tooltipMeta()}
                  </Label>
                </Tooltip>
              }
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                gap: space[8],
                paddingHorizontal: space[12],
                paddingVertical: space[8],
                cursor: "pointer",
                ...press.fade(),
              }}
            >
              <If when={runtime()}>
                {(id) => (
                  <View style={{ paddingTop: space[1], flexShrink: 0 }}>
                    <RuntimeMark
                      runtime={id()}
                      testID={`leader-task-runtime-${task().id}-${id()}`}
                    />
                  </View>
                )}
              </If>
              <View style={{ flex: 1, minWidth: 0, gap: space[4] }}>
                <Label
                  variant="small"
                  tone={propsRows.muted ? "mutedInk" : "ink"}
                  weight={weight.medium}
                  lines={2}
                  style={{ minWidth: 0 }}
                >
                  {task().title}
                </Label>
                <View
                  style={{
                    ...row,
                    justifyContent: "space-between",
                    gap: space[8],
                    minWidth: 0,
                  }}
                >
                  <Label
                    variant="caption"
                    tone="muted"
                    lines={1}
                    style={{ flex: 1, minWidth: 0 }}
                  >
                    {detail()}
                  </Label>
                  <View
                    testID={`leader-task-status-${task().id}`}
                    style={{ ...row, gap: space[4], flexShrink: 0 }}
                  >
                    <If when={state().inlineLabel}>
                      {(label) => (
                        <>
                          <Label
                            variant="caption"
                            tone={state().tone}
                            lines={1}
                            style={{ flexShrink: 0 }}
                          >
                            {label()}
                          </Label>
                          <Label
                            variant="caption"
                            tone="faint"
                            style={{ flexShrink: 0 }}
                          >
                            {"·"}
                          </Label>
                        </>
                      )}
                    </If>
                    <Label
                      variant="caption"
                      tone="faint"
                      lines={1}
                      style={{
                        flexShrink: 0,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {time().label}
                    </Label>
                    <If when={state().visual === "review_icon"}>
                      <ReviewEye
                        testID={`leader-task-state-review-${task().id}`}
                      />
                    </If>
                    <If when={state().visual === "running_icon"}>
                      <RunningRing
                        testID={`leader-task-state-running-${task().id}`}
                      />
                    </If>
                  </View>
                </View>
              </View>
            </View>
          );
        }}
      </Each>
    );
  }
}
