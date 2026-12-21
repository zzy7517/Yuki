import type {
  CaptainOperationView,
  ConversationInfo,
  MemberView,
} from "@yuki/client-contracts";
import type { JSX, Signal, ViewRef } from "nsh";
import type { Layout } from "../../components";
import { signal, View } from "nsh";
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
import { ModelSelect } from "../../components/model-select";
import { CloseButton } from "../../components/navigation-buttons";
import { icon, space } from "../../components/tokens";
import { chromeBackdrop, chromeSurface } from "../../ui/desktop-frame";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { useFeatures } from "../../services/features";
import { Proposal, Question } from "./approvals";
import { ConversationMembers } from "./member-list";
import { MemoryPanel, memoryScope } from "./memory-panel";
import { GroupStatus } from "./panel-status";
import { SectionHeading } from "./section-heading";

import { Empty, Tabs } from "../../ui";
import { LeaderBtw, type BtwThread } from "./leader-btw";
import { LeaderTasks } from "./leader-tasks";

export type PanelTab = "Tasks" | "Files" | "BTW" | "Context";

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
  return (
    host.pending().filter((entry) => entry.conversationId === id).length +
    waitingProposals(host, id).length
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
  btw?: () => BtwThread | undefined;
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
  onTask: (id: string) => void;
  onOpenOverview?: (() => void) | undefined;
  onRelatedTask: (id: string) => void;
  onCloseTask: () => void;
  onCloseDrawer: () => void;
}) {
  const host = useHost();
  const memory = () => memoryScope(host, props.id, props.info);
  const c = colors();
  const features = useFeatures();
  const tabs = () =>
    props.global
      ? ([
          { value: "Tasks", label: uiText("tasks2") },
          { value: "Files", label: uiText("workspaceFilesTab") },
          { value: "BTW", label: uiText("leaderBtw") },
        ] as const)
      : ([
          { value: "Context", label: uiText("chatContext") },
          { value: "Files", label: uiText("workspaceFilesTab") },
        ] as const);
  const tabbed = () => !!props.global || !!props.chatFiles;
  const currentTab = (): PanelTab => {
    if (props.global) return props.tab() === "Context" ? "Tasks" : props.tab();
    if (props.chatFiles) return props.tab() === "Files" ? "Files" : "Context";
    return "Context";
  };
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
  const waiting = () => asks().length + proposals().length;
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
          <GroupStatus waiting={waiting()} members={props.members} />
          <If when={docked() || tabbed()}>
            <View
              style={{
                ...row,
                justifyContent: docked() ? "space-between" : "center",
                gap: space[2],
                paddingLeft: docked() ? space[12] : 0,
                paddingRight: docked() ? space[8] : 0,
                height: space[40],
                flexShrink: 0,
                borderBottomWidth: 1,
                borderColor: c().border,
              }}
            >
              <If when={tabbed()}>
                <Tabs<PanelTab>
                  options={tabs()}
                  value={currentTab()}
                  stretch
                  labelVariant="small"
                  style={{ flex: 1, minWidth: 0, borderBottomWidth: 0 }}
                  onChange={panel.set}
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
          </If>
          <If when={tabbed() && currentTab() === "Files"}>
            {() => props.files?.()}
          </If>
          <If when={props.global && currentTab() === "BTW"}>
            <If
              when={
                host.can("sessions.sideQuestion") &&
                host.can("sessions.nativeActions")
              }
              else={<Empty title={uiText("btwUnavailable")} />}
            >
              <Each of={[props.btw?.()]} key={(thread) => thread}>
                {(thread) => (
                  <If
                    when={thread()}
                    else={<Empty title={uiText("sessionUnavailable")} />}
                  >
                    {(current) => (
                      <LeaderBtw thread={current()} phone={phone()} />
                    )}
                  </If>
                )}
              </Each>
            </If>
          </If>
          <If
            when={
              props.global ? currentTab() === "Tasks" : currentTab() !== "Files"
            }
          >
            <SmoothScroll style={grow} scrollbar={false}>
              <If when={props.global}>
                <LeaderTasks
                  id={props.id}
                  onTask={props.onTask}
                  onOpenOverview={
                    features.tasks() ? props.onOpenOverview : undefined
                  }
                />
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
                    <MemoryPanel id={props.id} scope={scope()} phone={false} />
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
