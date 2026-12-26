import type {
  BoardTaskView,
  CaptainOperationView,
  ConversationInfo,
  InboxItemView,
  MemberView,
} from "@yuki/client-contracts";
import type { JSX, Signal, ViewRef } from "nsh";
import type { Layout } from "../../components";
import { computed, effect, signal, View } from "nsh";
import { useFocusArea } from "../../app/focus-areas";
import {
  Button,
  Caption,
  colors,
  Compact,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { ModelSelect } from "../../components/host-model-picker";
import { CloseButton } from "../../ui/button";
import { border, control, icon, space } from "../../components/tokens";
import { chromeBackdrop, chromeSurface } from "../../ui/desktop-frame";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { useFeatures } from "../../services/features";
import { Proposal, Question } from "./approvals";
import { ConversationMembers } from "./member-list";
import { MemoryPanel, memoryScope } from "./memory-panel";
import { GroupStatus, LeaderStatusStrip } from "./panel-status";
import { SectionHeading } from "./section-heading";

import { Tabs } from "../../ui";
import { NeedsYou, useNeedsYou } from "./needs-you";
import { LeaderTasks } from "./leader-tasks";
import { partitionLeaderTasks } from "./leader-tasks-model";
import { ArtifactListPanel } from "../artifacts/artifact-list-panel";
import {
  countScopedArtifacts,
  type OpenArtifactInput,
} from "../../services/artifacts";

export type PanelTab = "NeedsYou" | "Tasks" | "Files" | "Artifacts" | "Context";

/** How much of the panel what waits for the user may take at most; the rest stays the middle's. */
const waitingMaxHeight = "50%";

/** Captain's proposals that wait for the user in a conversation, oldest first. */
export function waitingProposals(
  host: ReturnType<typeof useHost>,
  id: string,
): CaptainOperationView[] {
  return host
    .list<CaptainOperationView>("captain", "operations")
    .filter(
      (op) =>
        op.status === "pending" &&
        op.requiresApproval &&
        op.payload.originConversationId === id,
    )
    .sort((a, b) => a.createdAt - b.createdAt);
}

/** How many things in a conversation wait for the user: the panel button's dot.
 * Task status changes alone do not need an answer. */
export function panelAttention(
  host: ReturnType<typeof useHost>,
  id: string,
  _leaderProjectId?: string,
) {
  const laterTasks = new Set(
    host
      .tasks()
      .filter((task) => task.status === "later")
      .map((task) => task.id),
  );
  return (
    host
      .pending()
      .filter(
        (entry) =>
          entry.conversationId === id &&
          !(entry.taskId && laterTasks.has(entry.taskId)),
      ).length + waitingProposals(host, id).length
  );
}

/**
 * The conversation's panel (docs/DESIGN.md §2, the conversation page): the group's state in one
 * line on top; a tabbed middle (the context and its members, the tasks); what waits for the user
 * at the bottom, a question with its options where it is answered.
 */
export function ConversationPanel(props: {
  id: string;
  layout: Layout;
  captain?: boolean;
  taskId?: string;
  drawer: boolean;
  tab: Signal<PanelTab>;
  global?: boolean;
  /** Desktop ordinary chats: Context and Files share this panel. */
  chatFiles?: boolean;
  files?: () => JSX.Element;
  inspect?: JSX.Element;
  model: Signal<string>;
  info?: ConversationInfo;
  members: MemberView[];
  group: boolean;
  /** Who a message that names nobody goes to (the Leader version). */
  leaderId?: string | null;
  /** The project's main chat: its tasks are the project's, not only this chat's. */
  isMain?: boolean;
  /** Opens a project's settings, where its Leader is changed. */
  onManageProject?: (projectId: string) => void;
  memberSteps: string;
  onToggleSteps: (session: string) => void;
  onInvite: () => void;
  onRemove: (agentId: string) => void;
  onNeedConversation?: ((id: string) => void) | undefined;
  onNeedChannels?: (() => void) | undefined;
  onTask: (id: string) => void;
  onOpenOverview?: (() => void) | undefined;
  onRelatedTask: (id: string) => void;
  onCloseTask: () => void;
  onCloseDrawer: () => void;
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
}) {
  const host = useHost();
  const memory = () => memoryScope(host, props.id, props.info);
  const c = colors();
  const features = useFeatures();
  const byItem = (): boolean =>
    Boolean(props.global) && host.can("inbox.review");
  const items = useNeedsYou(byItem);
  const hasNeeds = (): boolean =>
    items().actions.length + items().reports.length > 0;
  // Once empty, stay on Tasks even if new work arrives while the user is reading it.
  effect(() => {
    if (
      props.global &&
      props.tab() === "NeedsYou" &&
      host.state().status === "open" &&
      !hasNeeds()
    ) {
      props.tab.set("Tasks");
    }
  });
  const leaderPartitions = computed(() =>
    props.global
      ? partitionLeaderTasks({
          tasks: host.tasks(),
          archived: host.list<BoardTaskView>("tasks", "archived"),
          conversationId: props.id,
          inboxItems: host.list<InboxItemView>("inbox", "items"),
          pendingInteractions: host.pending(),
          progressOnly: byItem(),
        })
      : undefined,
  );
  const hasArtifacts = () => !props.global && host.can("artifacts.list");
  const artifactCount = computed(() =>
    hasArtifacts()
      ? countScopedArtifacts(host, { conversationId: props.id })
      : 0,
  );
  const tabs = () => {
    const base: { value: PanelTab; label: string; count?: number }[] =
      props.global
        ? [
            {
              value: "Tasks",
              label: uiText("tasks2"),
              count: leaderPartitions()?.active ?? 0,
            },
            { value: "Files", label: uiText("workspaceFilesTab") },
          ]
        : [
            { value: "Context", label: uiText("chatContext") },
            ...(props.chatFiles
              ? [
                  {
                    value: "Files" as const,
                    label: uiText("workspaceFilesTab"),
                  },
                ]
              : []),
          ];
    if (hasNeeds()) {
      const count = items().actions.length;
      base.unshift({
        value: "NeedsYou",
        label: uiText("leaderTasksGroupAttention"),
        ...(count > 0 ? { count } : {}),
      });
    }
    if (hasArtifacts()) {
      const count = artifactCount();
      base.push({
        value: "Artifacts",
        label: uiText("artifactTabLabel"),
        ...(count > 0 ? { count } : {}),
      });
    }
    return base;
  };
  const tabbed = () => !!props.global || !!props.chatFiles || hasArtifacts();
  const currentTab = (): PanelTab => {
    const val = props.tab();
    if (val === "Artifacts" && hasArtifacts()) return "Artifacts";
    if (props.global) {
      if (val === "NeedsYou" && hasNeeds()) return val;
      return val === "Files" ? val : "Tasks";
    }
    if (props.chatFiles && val === "Files") return "Files";
    return "Context";
  };
  const showTaskTools = (): boolean => !byItem() || currentTab() === "Tasks";
  const panel = props.tab;
  const model = props.model;
  const savingModel = signal(false);
  const phone = () => props.layout === "phone";
  /** On small screens the close button sits beside the tabs. */
  const docked = () => props.drawer;
  /** The questions waiting in this conversation, oldest first: the first one takes the keys. */
  const questions = () =>
    host
      .pending()
      .filter((entry) => entry.conversationId === props.id)
      .sort((a, b) => a.createdAt - b.createdAt);
  const proposals = () => waitingProposals(host, props.id);
  /** The questions drawn here: where the host has them, in a group (Captain's are its
   * proposals). */
  const asks = () =>
    props.captain ? [] : features.pending() ? questions() : [];
  /** What waits for the user here, as the status line counts it and the bottom lists it. */
  const waiting = () => (byItem() ? 0 : asks().length + proposals().length);
  return <PanelTabs />;

  function PanelTabs() {
    let panelNode: ViewRef | undefined;
    const holdsFocus = signal(false);
    // F6 stops here too (DESIGN §12): the region takes the keys without a tab
    // stop of its own.
    useFocusArea({
      id: "panel",
      focus: () => panelNode?.focus(),
      focused: () => holdsFocus(),
    });
    return (
      <Compact>
        <View
          role="region"
          focusable
          accessibilityLabel={uiText("panel")}
          {...chromeBackdrop(!props.drawer)}
          ref={(node) => {
            panelNode = node;
          }}
          onFocusIn={() => holdsFocus.set(true)}
          onFocusOut={() => holdsFocus.set(false)}
          style={{
            ...grow,
            backgroundColor: chromeSurface(c(), !props.drawer),
          }}
        >
          <If when={!props.global}>
            <GroupStatus waiting={waiting()} members={props.members} />
          </If>
          <If when={docked() || tabbed()}>
            <View
              testID={props.global ? "leader-panel-tabs" : undefined}
              style={{
                ...row,
                justifyContent:
                  props.global || docked() ? "space-between" : "center",
                gap: space[4],
                paddingLeft: props.global || docked() ? space[12] : 0,
                paddingRight: props.global || docked() ? space[8] : 0,
                height: space[40],
                flexShrink: 0,
                borderBottomWidth: border.hair,
                borderColor: c().border,
              }}
            >
              <If when={tabbed()}>
                <Tabs<PanelTab>
                  options={tabs()}
                  value={currentTab()}
                  stretch={!props.global}
                  labelVariant="small"
                  style={{
                    flex: 1,
                    minWidth: 0,
                    borderBottomWidth: 0,
                    ...(props.global ? { paddingHorizontal: 0 } : {}),
                  }}
                  onChange={panel.set}
                />
              </If>
              <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
                <If
                  when={
                    props.global &&
                    showTaskTools() &&
                    features.tasks() &&
                    props.onOpenOverview
                  }
                >
                  <Button
                    label={uiText("openTaskOverview")}
                    accessibilityLabel={uiText("openTaskOverview")}
                    tooltip={uiText("openTaskOverview")}
                    icon="external"
                    iconOnly
                    tone="ghost"
                    labelTone="muted"
                    hoverTone="ink"
                    size={control.md}
                    focusRingKind="inset"
                    onPress={() => props.onOpenOverview?.()}
                  />
                </If>
                <If when={docked()}>
                  <CloseButton
                    iconSize={icon.sm}
                    style={{ backgroundColor: "transparent" }}
                    onPress={props.onCloseDrawer}
                  />
                </If>
              </View>
            </View>
          </If>
          <If when={showTaskTools() ? leaderPartitions() : undefined}>
            {(parts) => (
              <LeaderStatusStrip
                runningTasks={parts().running.length}
                attentionTasks={parts().attention.length}
                waitingChat={waiting()}
                members={props.members}
              />
            )}
          </If>
          {/* Keep unsent answers and review feedback while inspecting tasks or files. */}
          <If when={hasNeeds()}>
            <View
              style={{
                ...grow,
                display: currentTab() === "NeedsYou" ? "flex" : "none",
              }}
            >
              <SmoothScroll style={grow} scrollbar={false}>
                <NeedsYou
                  items={items()}
                  layout={props.layout}
                  onTask={props.onTask}
                  onConversation={props.onNeedConversation}
                  onChannels={props.onNeedChannels}
                  onOpenArtifact={props.onOpenArtifact}
                />
              </SmoothScroll>
            </View>
          </If>
          <If when={tabbed() && currentTab() === "Files"}>
            {() => props.files?.()}
          </If>
          <If when={tabbed() && currentTab() === "Artifacts"}>
            <ArtifactListPanel
              conversationId={props.global ? undefined : props.id}
              onOpen={props.onOpenArtifact}
            />
          </If>
          <If
            when={
              props.global
                ? currentTab() === "Tasks"
                : currentTab() !== "Files" && currentTab() !== "Artifacts"
            }
          >
            <SmoothScroll style={grow} scrollbar={false}>
              <If when={props.global}>
                <If when={leaderPartitions()}>
                  {(parts) => (
                    <LeaderTasks
                      layout={props.layout}
                      partitions={parts()}
                      onTask={props.onTask}
                    />
                  )}
                </If>
                <If when={memory()}>
                  {(scope) => (
                    <MemoryPanel
                      id={props.id}
                      scope={scope()}
                      phone={phone()}
                    />
                  )}
                </If>
                {props.inspect}
              </If>
              <If when={props.captain}>
                <View
                  style={{
                    padding: space[12],
                    gap: space[4],
                    borderBottomWidth: 1,
                    borderColor: c().border,
                  }}
                >
                  <Caption text={uiText("captainModel")} />
                  <View style={{ ...row, gap: space[8] }}>
                    <View style={{ flex: 1 }}>
                      <ModelSelect
                        value={model() || host.captain()?.model || ""}
                        onChange={model.set}
                      />
                    </View>
                    <Button
                      label={uiText("saveModel")}
                      tone="primary"
                      disabled={!model()}
                      busy={savingModel()}
                      onPress={() => {
                        if (savingModel() || !model()) return;
                        savingModel.set(true);
                        void host
                          .action(async () => {
                            await host.call("captain", "setModel", {
                              model: model(),
                            });
                            model.set("");
                          })
                          .finally(() => savingModel.set(false));
                      }}
                    />
                  </View>
                  <Label variant="caption" tone="muted">
                    {uiText("chooseTheModelUsedForCaptains")}
                  </Label>
                </View>
              </If>
              <If when={!props.global}>
                <If when={memory()}>
                  {(scope) => (
                    <MemoryPanel
                      id={props.id}
                      scope={scope()}
                      source={
                        props.info?.type === "project" &&
                        props.info.isMain !== true
                          ? "log_index"
                          : undefined
                      }
                      phone={false}
                    />
                  )}
                </If>
                <ConversationMembers
                  members={props.members}
                  group={props.group}
                  info={props.info}
                  leaderId={props.leaderId}
                  onManageProject={props.onManageProject}
                  expandedSession={props.memberSteps}
                  onToggleSteps={props.onToggleSteps}
                  onInvite={props.onInvite}
                  onRemove={props.onRemove}
                  hasOtherContent={Boolean(
                    props.captain || waiting() > 0 || memory(),
                  )}
                />
              </If>
            </SmoothScroll>
          </If>
          {/* At most half the panel, so the middle keeps its room however much waits. */}
          <If when={waiting() > 0}>
            <View
              testID="panel-waiting"
              style={{
                flexShrink: 0,
                maxHeight: waitingMaxHeight,
                borderTopWidth: 1,
                borderColor: c().border,
                backgroundColor: c().canvas,
              }}
            >
              <SectionHeading
                label={uiText("waitingForYouCaption")}
                count={waiting()}
              />
              {/* Sized by what it holds, shrunk only where the half is reached: `flex: 1` here
                  would give it no height at all under a bottom sized by its content. */}
              <SmoothScroll
                style={{ flexShrink: 1, minHeight: 0 }}
                scrollbar={false}
              >
                <View style={{ gap: space[8], padding: space[12] }}>
                  <Each of={asks()} key={(entry) => entry.id}>
                    {(entry, index) => (
                      <Question item={entry()} keys={index() === 0} />
                    )}
                  </Each>
                  <Each of={proposals()} key={(op) => op.id}>
                    {(op, index) => (
                      <Proposal
                        operation={op()}
                        keys={!asks().length && index() === 0}
                      />
                    )}
                  </Each>
                </View>
              </SmoothScroll>
            </View>
          </If>
        </View>
      </Compact>
    );
  }
}
