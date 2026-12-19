import type {
  CaptainOperationView,
  ConversationInfo,
  MemberView,
} from "@eta/client-contracts";
import type { JSX, Signal, ViewRef } from "nsh";
import type { Layout } from "../../components";
import { signal, View } from "nsh";
import { useFocusArea } from "../../app/focus-areas";
import {
  Button,
  Caption,
  colors,
  Compact,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { ModelSelect } from "../../components/model-select";
import { hoverFade } from "../../components/motion";
import { CloseButton } from "../../components/navigation-buttons";
import { control, icon, shadow, space, weight } from "../../components/tokens";
import { classic, corner, Skin } from "../../components/window-style";
import { chromeBackdrop, chromeSurface } from "../../ui/desktop-frame";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { useFeatures } from "../../services/features";
import { Proposal, Question } from "./approvals";
import { ConversationMembers } from "./member-list";
import { GroupStatus } from "./panel-status";
import { SectionHeading } from "./section-heading";

export type PanelTab = "Context" | "Tasks";

const panelTabs = [["Context", "context", "chatContext"]] as const;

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
 * Tasks are not among them: the panel does not list tasks. */
export function panelAttention(
  host: ReturnType<typeof useHost>,
  id: string,
  _leaderProjectId?: string,
): number {
  return (
    host.pending().filter((entry) => entry.conversationId === id).length +
    waitingProposals(host, id).length
  );
}

/**
 * The conversation's panel (docs/DESIGN.md §2, the conversation page): the group's state in one
 * line on top; a tabbed middle (the context and its members, the tasks); what waits for the user
 * at the bottom, a question with its options where it is answered. A task opened from here takes
 * the middle's place.
 */
export function ConversationPanel(props: {
  id: string;
  layout: Layout;
  captain?: boolean;
  taskId?: string;
  drawer: boolean;
  tab: Signal<PanelTab>;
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
  onRelatedTask: (id: string) => void;
  onCloseTask: () => void;
  onCloseDrawer: () => void;
  /** Desktop only: the fold control, on the tab row's side toward the transcript. */
  edge?: JSX.Element;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const skin = Skin();
  // A tab is drawn where the host has what fills it (the context's own parts likewise).
  const features = useFeatures();
  const tabs = (): readonly [readonly ["Context", "context", "chatContext"]] =>
    panelTabs;
  const panel = props.tab;
  const model = props.model;
  const savingModel = signal(false);
  const phone = (): boolean => props.layout === "phone";
  /** The tablet drawer: tabs start at the left, the close button sits at the right. */
  const docked = (): boolean => props.drawer && !phone();
  /** The questions waiting in this conversation, oldest first: the first one takes the keys. */
  const questions = () =>
    host
      .pending()
      .filter((entry) => entry.conversationId === props.id)
      .sort((a, b) => a.createdAt - b.createdAt);
  const proposals = (): CaptainOperationView[] =>
    waitingProposals(host, props.id);
  /** The questions drawn here: where the host has them, in a group (Captain's are its
   * proposals). */
  const asks = () =>
    props.captain ? [] : features.pending() ? questions() : [];
  /** What waits for the user here, as the status line counts it and the bottom lists it. */
  const waiting = (): number => asks().length + proposals().length;
  return <PanelTabs />;

  function PanelTabs(): JSX.Element {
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
          {...chromeBackdrop(skin(), !props.drawer)}
          ref={(node) => {
            panelNode = node;
          }}
          onFocusIn={() => holdsFocus.set(true)}
          onFocusOut={() => holdsFocus.set(false)}
          style={{
            ...grow,
            backgroundColor: chromeSurface(skin(), c(), !props.drawer),
          }}
        >
          <GroupStatus waiting={waiting()} members={props.members} />
          <If when={!!props.edge || docked() || tabs().length > 1}>
            <View
              style={{
                ...row,
                justifyContent: docked()
                  ? "space-between"
                  : props.edge
                    ? "flex-start"
                    : "center",
                gap: props.edge ? 0 : space[2],
                paddingLeft: docked() ? space[12] : 0,
                paddingRight: docked() ? space[8] : 0,
                height: space[40],
                flexShrink: 0,
                borderBottomWidth: 1,
                borderColor: c().border,
              }}
            >
              <If when={props.edge}>
                {(edge) => (
                  <View style={{ flexShrink: 0, marginLeft: space[4] }}>
                    {edge()}
                  </View>
                )}
              </If>
              <View
                style={
                  props.edge
                    ? {
                        ...row,
                        flexGrow: 1,
                        flexShrink: 1,
                        minWidth: 0,
                        justifyContent: "center",
                      }
                    : { ...row, flexShrink: 0 }
                }
              >
                <If when={tabs().length > 1}>
                  <View
                    style={{
                      ...row,
                      flexShrink: 0,
                      gap: space[2],
                      padding: space[2],
                      borderWidth: 1,
                      borderColor: c().border,
                      borderRadius: corner(skin(), "md"),
                      backgroundColor: c().overlay,
                    }}
                  >
                    <Each of={tabs()}>
                      {(tab) => {
                        const selected = (): boolean => panel() === tab()[0];
                        return (
                          <View
                            role="button"
                            accessibilityLabel={uiText(tab()[2])}
                            accessibilityState={{ selected: selected() }}
                            onPress={() => {
                              panel.set(tab()[0]);
                              if (props.taskId) {
                                props.onCloseTask();
                              }
                            }}
                            hoverStyle={{
                              backgroundColor: selected()
                                ? c().canvas
                                : c().selectedSoft,
                            }}
                            focusVisibleStyle={focusRing(c(), "inset")}
                            style={{
                              ...row,
                              gap: space[4],
                              height: space[24],
                              paddingHorizontal: space[12],
                              borderRadius: corner(skin(), "sm"),
                              cursor: "pointer",
                              backgroundColor: selected()
                                ? c().canvas
                                : "transparent",
                              boxShadow:
                                selected() && !classic(skin())
                                  ? shadow().control
                                  : undefined,
                              ...hoverFade(),
                            }}
                          >
                            <Icon
                              name={tab()[1]}
                              size={icon.sm}
                              tone={selected() ? "ink" : "muted"}
                            />
                            <If when={selected()}>
                              <Label variant="small" weight={weight.medium}>
                                {uiText(tab()[2])}
                              </Label>
                            </If>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </If>
              </View>
              <If when={props.edge && tabs().length > 1}>
                <View style={{ width: control.md + space[4], flexShrink: 0 }} />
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
          <SmoothScroll style={grow} scrollbar={false}>
            <If when={props.captain && panel() === "Context"}>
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
                      if (savingModel() || !model()) {
                        return;
                      }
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
            <If when={panel() === "Context"}>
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
              />
            </If>
          </SmoothScroll>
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
