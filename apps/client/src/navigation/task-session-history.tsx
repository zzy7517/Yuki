import type {
  BoardTaskView,
  WorkspaceSessionInfo,
} from "@yuki/client-contracts";
import { cleanup, computed, signal, View } from "nsh";
import { SearchField } from "../ui";
import { colors, focusRing, Label, row, SmoothScroll } from "../components";
import { EmptyState } from "../components/empty-state";
import { hoverFade } from "../components/motion";
import { space, weight } from "../components/tokens";
import { uiText, useText } from "../i18n";
import { taskSessionLabel } from "../pages/chat/task-sessions";
import { useHost } from "../services/host";
import { hostIdentity } from "../services/host-storage-key";

/** Load only while this tab is visible. The board publishes archived tasks separately. */
export function TaskSessionHistory(props: {
  maxHeight?: number | undefined;
  onPick: (session: WorkspaceSessionInfo) => void;
}) {
  const host = useHost();
  const c = colors();
  const text = useText();
  const sessions = signal<WorkspaceSessionInfo[] | undefined>(undefined);
  const failure = signal<{ problem: unknown } | undefined>(undefined);
  const query = signal("");
  const origin = hostIdentity(host.address());
  let closed = false;
  cleanup(() => {
    closed = true;
  });
  const current = () => !closed && origin === hostIdentity(host.address());
  async function load() {
    failure.set(undefined);
    try {
      const result = await host.call("taskWorkspace", "sessionHistory", {});
      if (current()) sessions.set(result.sessions);
    } catch (error) {
      if (current()) failure.set({ problem: error });
    }
  }
  void load();

  const items = computed(() => {
    const tasks = new Map(
      [...host.tasks(), ...host.list<BoardTaskView>("tasks", "archived")].map(
        (task) => [task.id, task] as const,
      ),
    );
    return (sessions() ?? []).flatMap((session) => {
      const task = tasks.get(session.taskId);
      if (!task || session.draft) return [];
      const name = taskSessionLabel(host, session);
      const title = `#${task.number} ${task.title}`;
      return [{ session, name, title, archived: task.archivedAt != null }];
    });
  });
  const matches = computed(() => {
    const key = query().trim().toLowerCase();
    return key
      ? items().filter(
          ({ name, title }) =>
            name.toLowerCase().includes(key) ||
            title.toLowerCase().includes(key),
        )
      : items();
  });
  return (
    <>
      <If when={items().length > 0}>
        <View style={{ paddingHorizontal: space[12], paddingTop: space[8] }}>
          <SearchField
            compact
            label={uiText("searchTitleOrNumber")}
            placeholder={uiText("searchTitleOrNumber")}
            value={query()}
            onChange={query.set}
          />
        </View>
      </If>
      <If
        when={matches().length > 0}
        else={
          <EmptyState
            size="page"
            status={failure() ? "error" : sessions() ? "empty" : "loading"}
            loading={uiText("loadingConversations")}
            error={{
              title: uiText("conversationsDidNotLoad"),
              problem: failure()?.problem,
              retry: () => void load(),
            }}
            empty={
              items().length
                ? { title: uiText("noGroupsMatch", { query: query().trim() }) }
                : {
                    title: uiText("taskSessionEmpty"),
                    description: uiText("taskSessionStart"),
                  }
            }
            style={{ paddingHorizontal: space[16], paddingVertical: space[24] }}
          />
        }
      >
        <SmoothScroll
          style={{
            flexShrink: 1,
            maxHeight: props.maxHeight,
            paddingVertical: space[4],
          }}
        >
          <Each of={matches()} key={(item) => item.session.conversationId}>
            {(item) => (
              <View
                testID={`task-session-${item().session.conversationId}`}
                role="button"
                accessibilityLabel={[
                  item().name,
                  item().title,
                  item().archived && text("archived"),
                ]
                  .filter(Boolean)
                  .join(" · ")}
                focusVisibleStyle={focusRing(c(), "inset")}
                hoverStyle={{ backgroundColor: c().selectedSoft }}
                onPress={() => {
                  if (current()) props.onPick(item().session);
                }}
                style={{
                  paddingHorizontal: space[16],
                  paddingVertical: space[8],
                  gap: space[2],
                  cursor: "pointer",
                  ...hoverFade(),
                }}
              >
                <Label variant="body" weight={weight.medium} lines={1}>
                  {item().name}
                </Label>
                <View style={{ ...row, gap: space[8] }}>
                  <Label
                    variant="small"
                    tone="muted"
                    style={{ flex: 1 }}
                    lines={1}
                  >
                    {item().title}
                  </Label>
                  <If when={item().archived}>
                    <Label variant="caption" tone="muted">
                      {text("archived")}
                    </Label>
                  </If>
                </View>
              </View>
            )}
          </Each>
        </SmoothScroll>
      </If>
    </>
  );
}
