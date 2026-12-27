import {
  type BoardTaskView,
  type ChatArchiveSettings,
  type ConversationSummary,
  type TaskBoardSettings,
  CHAT_RETENTION_DAYS,
  DEFAULT_CHAT_RETENTION_DAYS,
  DEFAULT_TASK_ARCHIVE_DAYS,
  TASK_ARCHIVE_DAYS,
} from "@yuki/client-contracts";

import { computed, signal, View, type JSX } from "nsh";

import { EmptyState } from "../../components/empty-state";
import { shownWhile } from "../../ui/pending";
import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { conversationProjectNames } from "../../services/bindings";
import { follow, useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { problemText } from "../../services/problem-text";
import { shortDate } from "../../services/time-format";
import { messageTime } from "../chat/message-time";
import { TaskGlyph } from "../tasks/status";
import {
  CheckControl,
  ConfirmDialog,
  SettingCell,
  SettingGroup,
  SettingRow,
  settingTriggerStyle,
  ActionItem,
  ActionMenu,
  Button,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
  control,
  icon,
  space,
  weight,
} from "../../ui";
import { SettingsPageContainer } from "./layout";
import { EntityRow } from "./section";

const chatRetentionLabel = (
  value: ChatArchiveSettings["deleteAfterDays"],
): string => {
  if (value === null) {
    return uiText("chatRetentionNever");
  }
  const label = uiText("chatRetentionDays", { days: value });
  return value === DEFAULT_CHAT_RETENTION_DAYS
    ? uiText("autoArchiveDefault", { label })
    : label;
};

function ChatRetention(): JSX.Element {
  const host = useHost();
  const saving = signal(false);
  const waiting = shownWhile(saving);
  const days = (): 90 | 7 | 30 | null => {
    const settings = host.section<ChatArchiveSettings>(
      "conversations",
      "archiveSettings",
    );
    return settings ? settings.deleteAfterDays : DEFAULT_CHAT_RETENTION_DAYS;
  };
  async function save(
    deleteAfterDays: ChatArchiveSettings["deleteAfterDays"],
  ): Promise<void> {
    if (saving() || days() === deleteAfterDays) {
      return;
    }
    saving.set(true);
    await host.action(() =>
      host.call("conversations", "setArchiveSettings", { deleteAfterDays }),
    );
    saving.set(false);
  }
  return (
    <SettingRow
      wide
      name={uiText("autoDeleteChats")}
      hint={uiText("autoDeleteChatsHint")}
    >
      <ActionMenu
        label={uiText("autoDeleteChats")}
        value={
          saving() && waiting()
            ? uiText("autoArchiveSaving")
            : chatRetentionLabel(days())
        }
        disabled={saving()}
        triggerStyle={settingTriggerStyle()}
      >
        <Each of={[...CHAT_RETENTION_DAYS, null]}>
          {(choice) => (
            <ActionItem
              label={chatRetentionLabel(choice())}
              checked={choice() === days()}
              onSelect={() => void save(choice())}
            />
          )}
        </Each>
      </ActionMenu>
    </SettingRow>
  );
}

function archivedOn(chat: ConversationSummary): string | undefined {
  return chat.archivedAt === undefined
    ? undefined
    : uiText("chatArchivedOn", {
        date: shortDate(chat.archivedAt),
      });
}

const dayLabel = (value: number | null): string => {
  const label =
    value === null
      ? uiText("chatRetentionNever")
      : uiText("autoArchiveDays", { days: value });
  return value === DEFAULT_TASK_ARCHIVE_DAYS
    ? uiText("autoArchiveDefault", { label })
    : label;
};

export function ArchiveSettings(props: {
  phone?: boolean;
  header?: JSX.Element;
}): JSX.Element {
  const host = useHost();
  const saving = signal(false);
  const days = (): 3 | 7 | 30 | null => {
    const stored = host.section<TaskBoardSettings>("tasks", "settings");
    return stored ? stored.archiveAfterDays : DEFAULT_TASK_ARCHIVE_DAYS;
  };
  async function setDays(
    value: TaskBoardSettings["archiveAfterDays"],
  ): Promise<void> {
    if (saving() || value === days()) {
      return;
    }
    saving.set(true);
    await host.action(() =>
      host.call("tasks", "setSettings", { archiveAfterDays: value }),
    );
    saving.set(false);
  }
  const conversations = computed(() =>
    host.conversations().filter((item) => item.archived),
  );
  const canDelete = (): boolean => host.can("conversations.deleteArchived");
  const archiveIcon = (): JSX.Element | undefined =>
    props.phone === true ? undefined : (
      <Icon name="archive" size={icon.md} tone="muted" />
    );
  const picked = signal(new Set<string>());
  const selected = computed(() =>
    conversations()
      .filter((chat) => picked().has(chat.id))
      .map((chat) => chat.id),
  );
  const allPicked = (): boolean => selected().length === conversations().length;
  const actionStyle = (): { paddingHorizontal: 4 } | undefined =>
    props.phone === true ? { paddingHorizontal: space[4] } : undefined;
  function toggleAll(): void {
    picked.set(
      new Set(allPicked() ? [] : conversations().map((chat) => chat.id)),
    );
  }
  function pick(id: string, checked: boolean): void {
    const next = new Set(picked());
    if (checked) {
      next.add(id);
    } else {
      next.delete(id);
    }
    picked.set(next);
  }
  const confirming = signal<string[]>([]);
  const deleting = signal(false);
  const failure = signal("");
  function closeDelete(): void {
    confirming.set([]);
    failure.set("");
  }
  async function deleteChats(): Promise<void> {
    const conversationIds = confirming();
    if (!canDelete() || deleting() || conversationIds.length === 0) {
      return;
    }
    deleting.set(true);
    failure.set("");
    try {
      const { deleted } = await host.call("conversations", "deleteArchived", {
        conversationIds,
      });
      const remaining = new Set(picked());
      for (const id of deleted) {
        remaining.delete(id);
      }
      picked.set(remaining);
      closeDelete();
      const count = conversationIds.length - deleted.length;
      if (count) {
        showToast({ title: uiText("archivedChatsSkipped", { count }) });
      }
    } catch (problem) {
      failure.set(problemText(problem, host.names));
    } finally {
      deleting.set(false);
    }
  }
  const tasks = (): BoardTaskView[] =>
    host
      .list<BoardTaskView>("tasks", "archived")
      .filter((item) => item.archivedAt !== null);
  const tasksLoad = useLoadState({ targets: () => ["tasks"] });
  const archiveTarget = (): "conversations" | "archivedConversations" =>
    host.archiveCounts() ? "archivedConversations" : "conversations";
  follow(archiveTarget);
  const conversationsLoad = useLoadState({ targets: () => [archiveTarget()] });
  const restoreConversation = (id: string): void => {
    pick(id, false);
    void host
      .optimistic(id, { archived: false }, () =>
        host.call("conversations", "update", {
          conversationId: id,
          archived: false,
        }),
      )
      .catch((problem: unknown) => {
        showToast({
          title: uiText("saveFailed"),
          body: problemText(problem, host.names),
          tone: "red",
          action: {
            label: uiText("retry"),
            onPress: () => {
              restoreConversation(id);
            },
          },
        });
      });
  };
  const restoreTask = (id: string): void => {
    void host
      .optimistic(id, { archivedAt: null }, () =>
        host.call("tasks", "unarchive", { taskId: id }),
      )
      .catch((problem: unknown) => {
        showToast({
          title: uiText("saveFailed"),
          body: problemText(problem, host.names),
          tone: "red",
          action: {
            label: uiText("retry"),
            onPress: () => {
              restoreTask(id);
            },
          },
        });
      });
  };
  const archivedChatsTitle = (): string => {
    const count =
      props.phone === true && allPicked() ? 0 : conversations().length;
    return count > 0
      ? `${uiText("archivedChats")} · ${count}`
      : uiText("archivedChats");
  };
  const archivedTasksTitle = (): string =>
    tasks().length > 0
      ? `${uiText("archivedTasks")} · ${tasks().length}`
      : uiText("archivedTasks");
  return (
    <View style={grow}>
      <SmoothScroll style={grow} scrollbar={false}>
        <SettingsPageContainer phone={props.phone}>
          {props.header}
          <If
            when={
              host.can("conversations.setArchiveSettings") ||
              host.can("tasks.setSettings")
            }
          >
            <SettingGroup title={uiText("archivedRetentionGroup")}>
              <If when={host.can("conversations.setArchiveSettings")}>
                <ChatRetention />
              </If>
              <If when={host.can("tasks.setSettings")}>
                <SettingRow
                  wide
                  name={uiText("autoArchive")}
                  hint={uiText("autoArchiveHint")}
                >
                  <ActionMenu
                    label={uiText("autoArchive")}
                    value={
                      saving() ? uiText("autoArchiveSaving") : dayLabel(days())
                    }
                    triggerStyle={settingTriggerStyle()}
                  >
                    <Each of={[...TASK_ARCHIVE_DAYS, null]}>
                      {(choice) => (
                        <ActionItem
                          label={dayLabel(choice())}
                          checked={choice() === days()}
                          onSelect={() => void setDays(choice())}
                        />
                      )}
                    </Each>
                  </ActionMenu>
                </SettingRow>
              </If>
            </SettingGroup>
          </If>

          <SettingGroup
            title={archivedChatsTitle()}
            actions={
              <If when={canDelete() && conversations().length}>
                <Button
                  label={uiText(
                    allPicked() ? "deselectAllChats" : "selectAllChats",
                  )}
                  size={props.phone === true ? control.md : control.sm}
                  style={actionStyle()}
                  tone="ghost"
                  disabled={deleting()}
                  onPress={toggleAll}
                />
                <Button
                  label={uiText("deleteSelectedChats", {
                    count: selected().length,
                  })}
                  size={props.phone === true ? control.md : control.sm}
                  style={actionStyle()}
                  disabled={!selected().length || deleting()}
                  onPress={() => {
                    confirming.set(selected());
                  }}
                />
              </If>
            }
          >
            <If
              when={conversations().length}
              else={
                <SettingCell>
                  <EmptyState
                    size="row"
                    status={conversationsLoad.shown()}
                    loading={uiText("loadingConversations")}
                    error={{
                      title: uiText("conversationsDidNotLoad"),
                      retry: conversationsLoad.retry,
                      retrying: conversationsLoad.retrying(),
                    }}
                    empty={{ title: uiText("archivedConversationsEmpty") }}
                    style={{
                      paddingHorizontal: space[16],
                      paddingVertical: space[12],
                    }}
                  />
                </SettingCell>
              }
            >
              <Each
                of={conversations()}
                key={(item: ConversationSummary) => item.id}
              >
                {(item) => (
                  <SettingCell>
                    <EntityRow
                      grouped
                      title={item().name}
                      leading={
                        canDelete() ? (
                          <CheckControl
                            label={uiText("selectArchivedChat", {
                              name: item().name,
                            })}
                            checked={picked().has(item().id)}
                            disabled={deleting()}
                            size={space[16]}
                            style={{
                              width: control.touch,
                              height: control.touch,
                              alignItems: "center",
                              justifyContent: "center",
                            }}
                            onChange={(checked) => {
                              pick(item().id, checked);
                            }}
                          />
                        ) : (
                          archiveIcon()
                        )
                      }
                      meta={
                        props.phone === true ? (
                          <Label variant="small" tone="muted" lines={2}>
                            {[
                              item().workspaceTask
                                ? `#${item().workspaceTask!.number} ${item().workspaceTask!.title}`.trim()
                                : undefined,
                              archivedOn(item()) ??
                                messageTime(
                                  item().lastMessageAt ?? item().updatedAt,
                                  false,
                                ),
                              item().preview,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </Label>
                        ) : (
                          [
                            item().workspaceTask
                              ? `#${item().workspaceTask!.number} ${item().workspaceTask!.title}`.trim()
                              : (conversationProjectNames(
                                  item(),
                                  host.projects(),
                                  host.deletedProjects(),
                                ) ?? uiText("generalChatSubtitle")),
                            archivedOn(item()),
                          ]
                            .filter(Boolean)
                            .join(" · ")
                        )
                      }
                      lane={false}
                      menuLabel={item().name}
                      menuDisabled={deleting()}
                      menu={
                        <>
                          <ActionItem
                            label={uiText("restore")}
                            onSelect={() => {
                              restoreConversation(item().id);
                            }}
                          />
                          <If when={canDelete()}>
                            <ActionItem
                              label={uiText("deleteChat")}
                              onSelect={() => {
                                confirming.set([item().id]);
                              }}
                            />
                          </If>
                        </>
                      }
                    />
                  </SettingCell>
                )}
              </Each>
            </If>
          </SettingGroup>

          <SettingGroup title={archivedTasksTitle()}>
            <If
              when={tasks().length}
              else={
                <SettingCell
                  style={{
                    paddingHorizontal: space[16],
                    paddingVertical: space[12],
                  }}
                >
                  <EmptyState
                    size="row"
                    status={tasksLoad.shown()}
                    loading={uiText("loadingTasks")}
                    error={{
                      title: uiText("tasksDidNotLoad"),
                      retry: tasksLoad.retry,
                      retrying: tasksLoad.retrying(),
                    }}
                    empty={{
                      title: uiText("archivedTasksEmpty"),
                      description: uiText("archivedTasksEmptyHint"),
                    }}
                  />
                </SettingCell>
              }
            >
              <Each of={tasks()} key={(item) => item.id}>
                {(item) => (
                  <ArchivedTaskRow
                    task={item()}
                    onRestore={() => {
                      restoreTask(item().id);
                    }}
                  />
                )}
              </Each>
            </If>
          </SettingGroup>
        </SettingsPageContainer>
      </SmoothScroll>
      <If when={canDelete() && confirming().length}>
        <ConfirmDialog
          phone={props.phone === true}
          title={uiText(
            confirming().length === 1 ? "deleteChatTitle" : "deleteChatsTitle",
            { count: confirming().length },
          )}
          description={uiText("deleteChatsDescription")}
          confirmLabel={uiText(
            confirming().length === 1 ? "deleteChat" : "deleteChats",
          )}
          tone="danger"
          busy={deleting()}
          error={failure()}
          onConfirm={() => void deleteChats()}
          onClose={closeDelete}
        />
      </If>
    </View>
  );
}

/** One archived task: its status, number and title, who put it away and when, and Restore. */
function ArchivedTaskRow(props: {
  task: BoardTaskView;
  onRestore: () => void;
}): JSX.Element {
  const host = useHost();
  const by = (): string => {
    const who = props.task.archivedBy;
    if (who === "auto") {
      return uiText("archivedByAuto");
    }
    if (who === "user" || typeof who !== "string") {
      return uiText("archivedByUser");
    }
    return host.agentDisplay(who)?.name ?? uiText("taskDeletedAgent");
  };
  const when = (): string =>
    shortDate(props.task.archivedAt ?? props.task.updatedAt);
  return (
    <SettingCell
      style={{
        ...row,
        minHeight: space[40],
        flexShrink: 0,
        gap: space[8],
        paddingHorizontal: space[16],
        paddingVertical: space[12],
      }}
    >
      <View
        style={{
          width: space[24],
          height: space[24],
          flexShrink: 0,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <TaskGlyph status={props.task.status} size={icon.md} />
      </View>
      <Label
        variant="small"
        tone="muted"
        mono
        style={{ width: space[32], flexShrink: 0 }}
      >
        {`#${props.task.number}`}
      </Label>
      <Label weight={weight.medium} style={{ flex: 1, minWidth: 0 }}>
        {props.task.title}
      </Label>
      <Label variant="small" tone="muted" style={{ flexShrink: 0 }}>
        {`${by()} · ${when()}`}
      </Label>
      <Button
        label={uiText("restore")}
        size={control.sm}
        style={{ flexShrink: 0, paddingHorizontal: space[8] }}
        onPress={props.onRestore}
      />
    </SettingCell>
  );
}
