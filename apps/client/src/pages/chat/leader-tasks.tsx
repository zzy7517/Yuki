import type { BoardTaskView } from "@yuki/client-contracts";
import { isExecutingRunStatus } from "@yuki/client-contracts";
import { cleanup, computed, signal, View } from "nsh";
import { Label, row } from "../../components";
import { runtimeHasMark, RuntimeMark } from "../../components/runtime-mark";
import { space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import { Disclosure, ListRow } from "../../ui";
import { taskExecutorRuntime } from "../tasks/facts";
import { statusName, TaskGlyph, tones } from "../tasks/status";
import { SectionHeading, ViewAll } from "./section-heading";

function ended(task: BoardTaskView): number {
  return Number(task.status === "done" || task.status === "cancelled");
}

/** Time in the current run, otherwise time since the task last moved. */
function elapsed(task: BoardTaskView, now: number): string {
  const active =
    task.status === "in_progress" && isExecutingRunStatus(task.runStatus);
  const since =
    (active ? task.runStartedAt : task.lastActivityAt) ?? task.updatedAt;
  const minutes = Math.floor((now - since) / 60_000);
  if (minutes < 1) return uiText("taskJustNow");
  if (minutes < 60) return uiText("taskMinutes", { count: minutes });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return uiText("taskHours", { count: hours });
  return uiText("subDays", { n: Math.floor(hours / 24) });
}

export function LeaderTasks(props: {
  id: string;
  onTask: (id: string) => void;
  onOpenOverview?: (() => void) | undefined;
}) {
  const host = useHost();
  const now = signal(Date.now());
  const tick = setInterval(() => now.set(Date.now()), 60_000);
  cleanup(() => clearInterval(tick));
  const fromHere = (task: BoardTaskView) =>
    task.createdBy.kind === "agent" &&
    (task.originConversationId === undefined
      ? task.conversationId
      : task.originConversationId) === props.id;
  const tasks = computed(() =>
    host
      .tasks()
      .filter(fromHere)
      .sort((a, b) => ended(a) - ended(b) || b.number - a.number),
  );
  const archived = computed(() =>
    host.list<BoardTaskView>("tasks", "archived").filter(fromHere),
  );
  const projects = computed(
    () => new Map(host.projects().map((p) => [p.id, p.name])),
  );
  return (
    <View testID="leader-tasks">
      <If when={props.onOpenOverview}>
        {(openOverview) => (
          <SectionHeading
            label={uiText("overviewView")}
            count={host.tasks().length}
          >
            <ViewAll
              label={uiText("openTaskOverview")}
              onPress={openOverview()}
            />
          </SectionHeading>
        )}
      </If>
      <If when={!tasks().length && !archived().length}>
        <Label variant="small" tone="muted" style={{ padding: space[12] }}>
          {uiText("noTasksInThisGroupYet")}
        </Label>
      </If>
      <Rows entries={tasks()} />
      <If when={archived().length}>
        <Disclosure.Root>
          <Disclosure.Trigger
            label={uiText("archived", { length: archived().length })}
            style={{ padding: space[12] }}
          />
          <Disclosure.Content>
            <Rows entries={archived()} />
          </Disclosure.Content>
        </Disclosure.Root>
      </If>
    </View>
  );

  function Rows(propsRows: { entries: BoardTaskView[] }) {
    return (
      <Each of={propsRows.entries} key={(task) => task.id}>
        {(task) => {
          const runtime = computed(() => {
            const id = taskExecutorRuntime(task(), host.agent);
            return id && runtimeHasMark(id) ? id : undefined;
          });
          const time = computed(() => elapsed(task(), now()));
          const detail = () =>
            ["#" + task().number, projects().get(task().projectId ?? "")]
              .filter(Boolean)
              .join(" · ");
          return (
            <ListRow
              title={task().title}
              detail={detail()}
              detailLines={1}
              accessibilityLabel={[
                task().title,
                statusName(task().status),
                detail(),
                runtimeName(runtime() ?? ""),
                time(),
              ]
                .filter(Boolean)
                .join(" · ")}
              leading={
                <View style={{ ...row, gap: space[4] }}>
                  <TaskGlyph status={task().status} />
                  <If when={runtime()}>
                    {(id) => (
                      <RuntimeMark
                        runtime={id()}
                        testID={`leader-task-runtime-${task().id}-${id()}`}
                      />
                    )}
                  </If>
                </View>
              }
              trailing={
                <View style={{ alignItems: "flex-end", gap: space[2] }}>
                  <Label variant="small" tone={tones[task().status]}>
                    {statusName(task().status)}
                  </Label>
                  <Label variant="small" tone="muted">
                    {time()}
                  </Label>
                </View>
              }
              onPress={() => props.onTask(task().id)}
            />
          );
        }}
      </Each>
    );
  }
}
