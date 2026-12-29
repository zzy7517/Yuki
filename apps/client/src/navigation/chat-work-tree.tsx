import {
  type BoardTaskView,
  type ConversationSummary,
} from "@yuki/client-contracts";
import { type JSX, View } from "nsh";
import { Button, row, control, space } from "../ui";
import { chatUnreadTotal } from "../services/unread";
import { type ChatFolder } from "./project-tree";
import { ProjectHeading } from "./project-folder";
import { ProjectWork, TaskL2Children } from "./project-work";
import type { ChatListState } from "./chat-list-state";
import type { ChatRows } from "./chat-rows";
import { chatDrag } from "./chat-drag";

export function ChatWorkTree(input: {
  state: ChatListState;
  rows: ChatRows;
}): JSX.Element {
  const { props, tree, catalog, actions, tasks: taskState } = input.state;
  const { work, hasWork, showProjectWork } = taskState;
  const { folderOpen, projectDrag, contacts } = tree;
  const { direct, single, running, live, phone, swarmChildren } = catalog;
  const { menu } = actions;
  const { rowOf, projectRows } = input.rows;
  /** Both layouts use the same rows and selection. Only classic sections own a folder. */
  return (
    <Each of={work.sections()} key={(section) => section.key}>
      {(section) => {
        const folder = (): ChatFolder | undefined => section().folder;
        const chats = (): ConversationSummary[] => folder()?.chats ?? [];
        const open = (): boolean => {
          const current = folder();
          return !current || folderOpen(current.id);
        };
        const byAgent = (): boolean =>
          !folder() || (direct() && folder()?.project !== undefined);
        const tasks = (): BoardTaskView[] => section().tasks;
        const fullRows = (): boolean => {
          const current = folder();
          return !current || showProjectWork(current);
        };
        const hasSelectedTask = (): boolean =>
          props.selectedTask !== undefined &&
          props.selectedTask !== "" &&
          tasks().some((task) => task.id === props.selectedTask);
        const nestedMembers = (): ReturnType<typeof swarmChildren> =>
          chats().flatMap((chat) => swarmChildren(chat.id));
        const nestedChats = (): ConversationSummary[] =>
          nestedMembers().map((entry) => entry.conversation);
        const hasSelectedChat = (): boolean =>
          (props.selectedTask === undefined ||
            props.selectedTask === "" ||
            !single()) &&
          (chats().some((chat) => chat.id === props.selected) ||
            nestedChats().some((chat) => chat.id === props.selected));
        // Only a folded project carries the selected highlight; expanded, the active child row does.
        const headingSelected = (): boolean =>
          !open() && (hasSelectedTask() || hasSelectedChat());

        const drag = chatDrag(chats);
        const taskChatList = (): ConversationSummary[] => {
          const itemIds = new Set(tasks().map((task) => task.id));
          if (itemIds.size === 0) {
            return [];
          }
          return live().filter(
            (chat) =>
              chat.workspaceTask !== undefined &&
              itemIds.has(chat.workspaceTask.taskId),
          );
        };
        /** The row's pill: the folder's unread chats (including nested swarm workers and L2 task free chats), theirs to show once it is open. */
        const unread = (): number =>
          chatUnreadTotal([...chats(), ...nestedChats(), ...taskChatList()]);
        const isWorking = (): number => {
          const chatWorking = [...chats(), ...taskChatList()].filter((chat) =>
            running(chat),
          ).length;
          const swarmWorking = nestedMembers().filter(
            (entry) =>
              (!entry.member.killed && entry.member.state === "working") ||
              running(entry.conversation),
          ).length;
          return chatWorking + swarmWorking;
        };
        return (
          <>
            <If when={folder()}>
              {(group) => (
                <ProjectHeading
                  folder={group()}
                  open={open()}
                  selected={headingSelected()}
                  direct={byAgent()}
                  work={fullRows() ? tasks() : undefined}
                  phone={phone()}
                  hasTopics={
                    chats().length > 0 ||
                    contacts(group()).length > 0 ||
                    hasWork(group())
                  }
                  running={isWorking()}
                  unread={unread()}
                  drag={projectDrag}
                  onCreate={props.onCreate}
                  onManageProject={props.onManageProject}
                />
              )}
            </If>
            <If when={open() && byAgent()}>
              <If when={fullRows()}>
                <ProjectWork
                  layout={work.layout()}
                  tasks={tasks()}
                  selectedTask={props.selectedTask}
                  taskLinks={props.taskLinks}
                  onChatMenu={(chatId, at) => {
                    menu.set({ id: chatId, at });
                  }}
                />
              </If>
              <If when={single() && !fullRows()}>
                <Each of={tasks()} key={(task) => task.id}>
                  {(task) => (
                    <>
                      <View
                        style={{
                          ...row,
                          paddingLeft: space[24],
                          paddingRight: space[8],
                        }}
                      >
                        <Button
                          label={`#${task().number} ${task().title}`}
                          tone="ghost"
                          icon="tasks"
                          size={phone() ? control.touch : control.md}
                          style={{
                            flex: 1,
                            minWidth: 0,
                            justifyContent: "flex-start",
                          }}
                          onPress={() => {
                            props.taskLinks?.open(task().id, "main");
                          }}
                        />
                      </View>
                      <TaskL2Children
                        task={task()}
                        selectedTask={props.selectedTask}
                        phone={phone()}
                        indent={space[32] + space[8]}
                        taskLinks={props.taskLinks}
                        onChatMenu={(chatId, at) => {
                          menu.set({ id: chatId, at });
                        }}
                      />
                    </>
                  )}
                </Each>
              </If>
              <If when={folder()}>{(group) => projectRows(group)}</If>
            </If>
            <If when={open() && !byAgent()}>
              <Each of={chats()} key={(chat) => chat.id}>
                {(chat) => rowOf(chat, true, true, drag)}
              </Each>
            </If>
          </>
        );
      }}
    </Each>
  );
}
