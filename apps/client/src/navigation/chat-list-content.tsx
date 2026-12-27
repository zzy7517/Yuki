import { type JSX, View } from "nsh";
import { EmptyState } from "../components/empty-state";
import { uiText, useText } from "../i18n";
import { useLoadState } from "../services/load-status";
import { grow, Label, SmoothScroll, space } from "../ui";
import { WorkingAgents } from "./project-work";
import type { ChatListState } from "./chat-list-state";
import type { ChatRows } from "./chat-rows";
import { ChatGroups } from "./chat-groups";

export function ChatListContent(input: {
  state: ChatListState;
  rows: ChatRows;
}): JSX.Element {
  const {
    props,
    create,
    query,
    attach,
    rememberOffset,
    catalog,
    tree,
    tasks,
    sections,
  } = input.state;
  const { phone, direct, projects, home, live, createLabel } = catalog;
  const { folders } = tree;
  const { work } = tasks;
  const { searchingNow, matches, archivedCount } = sections;
  const { rowOf } = input.rows;
  const text = useText();
  const load = useLoadState({ targets: () => ["conversations"] });
  return (
    <View style={grow}>
      <SmoothScroll
        ref={attach}
        onScroll={(event) => {
          rememberOffset(event.offset.y);
        }}
        style={grow}
        scrollbar={false}
      >
        {/* Phone search and the collapsed rail read flat. The full list includes archived chats. */}
        <If when={searchingNow()}>
          <Each of={matches()} key={(group) => group.id}>
            {(group) => rowOf(group, false)}
          </Each>
          <If when={matches().length === 0}>
            <EmptyState
              size="row"
              status="empty"
              loading={null}
              error={null}
              empty={{
                title: uiText("noGroupsMatch", { query: query() }),
                actions: [
                  {
                    label: uiText("clearSearch"),
                    onPress: () => {
                      query.set("");
                    },
                  },
                ],
              }}
              announce
              style={{
                paddingHorizontal: space[16],
                paddingVertical: space[12],
              }}
            />
          </If>
        </If>
        <If when={!searchingNow() && props.collapsed}>
          <WorkingAgents
            projects={projects()}
            chats={live()}
            selected={props.selected}
            selectedTask={props.selectedTask}
            onOpenTask={props.taskLinks?.open}
            onConversation={props.onConversation}
          />
        </If>
        <If when={!searchingNow() && props.collapsed !== true}>
          <ChatGroups state={input.state} rows={input.rows} />
          <If when={work.byTask() && !work.sections()[0]?.tasks.length}>
            <Label variant="small" tone="muted" style={{ padding: space[16] }}>
              {uiText("noTasksMatchTheFilters")}
            </Label>
          </If>
          <If
            when={
              !work.byTask() &&
              (phone() && !direct()
                ? live().length === 0
                : folders().length === 0 && archivedCount() === 0) &&
              !home()
            }
          >
            <EmptyState
              size="row"
              status={load.shown()}
              loading={uiText("loadingConversations")}
              error={{
                title: uiText("conversationsDidNotLoad"),
                retry: load.retry,
                retrying: load.retrying(),
              }}
              empty={{
                title: text("noConversations"),
                actions:
                  phone() && !direct()
                    ? [{ label: createLabel(), onPress: create }]
                    : [],
              }}
              style={{
                paddingHorizontal: space[16],
                paddingVertical: space[12],
              }}
            />
          </If>
        </If>
      </SmoothScroll>
    </View>
  );
}
