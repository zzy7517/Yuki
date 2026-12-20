import type { BoardTaskView } from "@eta/client-contracts";
import { computed, View } from "nsh";
import { Label } from "../../components";
import { space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { Disclosure, ListRow } from "../../ui";
import { statusName, TaskGlyph, tones } from "../tasks/status";

function ended(task: BoardTaskView): number {
  return Number(task.status === "done" || task.status === "cancelled");
}

export function LeaderTasks(props: {
  id: string;
  onTask: (id: string) => void;
}) {
  const host = useHost();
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
              ].join(" · ")}
              leading={<TaskGlyph status={task().status} />}
              trailing={
                <Label variant="small" tone={tones[task().status]}>
                  {statusName(task().status)}
                </Label>
              }
              onPress={() => props.onTask(task().id)}
            />
          );
        }}
      </Each>
    );
  }
}
