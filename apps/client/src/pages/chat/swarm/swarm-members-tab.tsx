import { type JSX, signal, View } from "nsh";
import { RuntimeMark } from "../../../components/runtime-mark";
import { showToast } from "../../../components/toast";
import { uiText } from "../../../i18n";
import { problemText } from "../../../services/problem-text";
import {
  buildMemberTree,
  type ConversationSwarmController,
  formatRuntimeModel,
  type SwarmMemberTreeRow,
} from "../../../services/swarms";
import {
  Badge,
  border,
  Button,
  colors,
  ConfirmDialog,
  control,
  focusRing,
  hint,
  hoverFade,
  Icon,
  icon,
  Label,
  opacity,
  radius,
  row,
  SmoothScroll,
  space,
  weight,
} from "../../../ui";
import { canHover } from "../../../ui/pointer";
import {
  SwarmAvatarWithDot,
  swarmStateLabel,
  swarmStateTone,
  tabularStyle,
} from "./swarm-shared";
import { SwarmUsageBadge } from "./swarm-worker-bar";

const memberRowMinHeight = 52;
const memberRowPhoneHeight = 64;
const MAX_VISUAL_HELPER_DEPTH = 3;

type SwarmSnapshot = NonNullable<
  ReturnType<ConversationSwarmController["snapshot"]>
>;
type SwarmMember = SwarmMemberTreeRow["member"];

function memberSubtext(member: SwarmMember): string {
  if (
    member.state === "working" &&
    member.activity !== null &&
    member.activity.trim() !== ""
  ) {
    return member.activity.trim();
  }
  return member.brief?.trim() ?? "";
}

function MemberRuntimeTag(props: {
  runtime: string;
  model: string | null | undefined;
}): JSX.Element {
  const text = (): string => formatRuntimeModel(props.runtime, props.model);
  return (
    <If when={text() !== ""}>
      <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
        <If when={props.runtime !== ""}>
          <RuntimeMark runtime={props.runtime} size={icon.sm} monochrome />
        </If>
        <Label variant="caption" mono tone="muted" lines={1}>
          {text()}
        </Label>
      </View>
    </If>
  );
}

function MemberBranchTag(props: {
  branch: string | null | undefined;
  memberName: string;
}): JSX.Element {
  const c = colors();
  const value = (): string => props.branch?.trim() ?? "";
  return (
    <If when={value() !== ""}>
      <View
        testID={`swarm-member-branch-${props.memberName}`}
        accessibilityLabel={uiText("swarmWorkerBranch", { branch: value() })}
        tooltip={hint(uiText("swarmWorkerBranch", { branch: value() }), c)}
        style={{ ...row, gap: space[4], flexShrink: 1, minWidth: 0 }}
      >
        <Icon name="gitBranch" size={icon.sm} tone="muted" />
        <Label variant="caption" mono tone="muted" lines={1}>
          {value()}
        </Label>
      </View>
    </If>
  );
}

export interface SwarmMembersTabProps {
  snapshot: () => SwarmSnapshot;
  swarm: ConversationSwarmController;
  phone: boolean;
  wide: boolean;
  onOpenConversation: (id: string) => void;
}

/**
 * Swarm Panel Members tab: parent-child member tree, state, activity/brief, runtime & model,
 * board post & unread counts, open-chat action, and explicit-confirmation Kill action.
 */
export function SwarmMembersTab(props: SwarmMembersTabProps): JSX.Element {
  const c = colors();
  const killTarget = signal<string | null>(null);
  const killing = signal(false);
  const killError = signal("");

  const treeRows = (): SwarmMemberTreeRow[] =>
    buildMemberTree(props.snapshot());

  async function runKill(name: string): Promise<void> {
    if (killing()) {
      return;
    }
    killing.set(true);
    killError.set("");
    try {
      await props.swarm.kill(name);
      killTarget.set(null);
      showToast({ title: uiText("swarmMemberKilledToast", { name }) });
    } catch (error) {
      killError.set(problemText(error));
    } finally {
      killing.set(false);
    }
  }

  return (
    <View testID="swarm-tab-members" style={{ flex: 1, minHeight: 0 }}>
      <SmoothScroll
        style={{ flex: 1 }}
        contentStyle={{
          padding: props.phone ? space[16] : space[20],
          gap: space[4],
        }}
        scrollbar={false}
      >
        <Each of={treeRows()} key={(entry) => entry.member.name}>
          {(entry, index) => {
            const member = (): SwarmMember => entry().member;
            const depth = (): number => entry().depth;
            const killed = (): boolean => member().state === "killed";
            const canOpen = (): boolean =>
              !killed() && member().conversationId !== "";
            const showKill = (): boolean =>
              !killed() &&
              member().role !== "coordinator" &&
              props.snapshot().swarm.done === null &&
              props.swarm.canKill();
            const subtext = (): string => memberSubtext(member());
            const indentDepth = (): number =>
              depth() >= 2 ? Math.min(depth() - 1, MAX_VISUAL_HELPER_DEPTH) : 0;

            return (
              <View
                style={{
                  ...(indentDepth() > 0
                    ? {
                        marginLeft: indentDepth() * space[24],
                        paddingLeft: space[12],
                        borderLeftWidth: border.hair,
                        borderColor: c().border,
                      }
                    : {}),
                  opacity: killed() ? opacity.disabled : 1,
                }}
              >
                <View
                  style={{
                    ...row,
                    minHeight: props.phone
                      ? memberRowPhoneHeight
                      : memberRowMinHeight,
                    gap: space[8],
                    paddingVertical: space[4],
                  }}
                >
                  <View
                    testID={`swarm-member-row-${member().name}`}
                    role="button"
                    accessibilityLabel={uiText("swarmOpenMemberChat", {
                      name: member().name,
                    })}
                    accessibilityState={{ disabled: !canOpen() }}
                    onPress={() => {
                      if (canOpen()) {
                        props.onOpenConversation(member().conversationId);
                      }
                    }}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    hoverStyle={
                      canOpen()
                        ? { backgroundColor: c().selectedSoft }
                        : undefined
                    }
                    style={{
                      ...row,
                      ...hoverFade(),
                      flex: 1,
                      minWidth: 0,
                      gap: space[12],
                      paddingHorizontal: space[8],
                      paddingVertical: space[8],
                      borderRadius: radius.md,
                      cursor: canOpen() ? "pointer" : "default",
                    }}
                  >
                    <SwarmAvatarWithDot
                      name={member().name}
                      role={member().role}
                      state={member().state}
                      done={member().done}
                      phaseIndex={index()}
                      showDot={!killed()}
                    />

                    <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                      <View style={{ ...row, gap: space[8], minWidth: 0 }}>
                        <Label
                          variant="small"
                          weight={weight.strong}
                          tone="ink"
                          lines={1}
                          style={
                            killed()
                              ? { textDecorationLine: "line-through" }
                              : undefined
                          }
                        >
                          {member().name}
                        </Label>

                        <If when={member().role === "coordinator"}>
                          <Badge
                            size="caption"
                            tone="neutral"
                            label={uiText("swarmCoordinatorRole")}
                          />
                        </If>

                        <If
                          when={
                            member().group !== null && member().group !== ""
                          }
                        >
                          <Badge
                            size="caption"
                            tone="neutral"
                            label={member().group ?? ""}
                          />
                        </If>

                        <Label
                          variant="caption"
                          tone={swarmStateTone(member().state, member().done)}
                          lines={1}
                        >
                          {swarmStateLabel(member().state, member().done)}
                        </Label>

                        <If when={!killed() && member().unread > 0}>
                          <Badge
                            testID={`swarm-member-unread-${member().name}`}
                            size="caption"
                            tone="neutral"
                            count={member().unread}
                            label={uiText("swarmMemberUnread", {
                              count: member().unread,
                            })}
                          />
                        </If>
                      </View>

                      <If when={subtext() !== ""}>
                        <Label variant="caption" tone="muted" lines={1}>
                          {subtext()}
                        </Label>
                      </If>

                      <If when={!props.wide}>
                        <View
                          style={{
                            ...row,
                            flexWrap: "wrap",
                            gap: space[8],
                            minWidth: 0,
                          }}
                        >
                          <MemberRuntimeTag
                            runtime={member().runtime}
                            model={member().model}
                          />
                          <MemberBranchTag
                            branch={member().branch}
                            memberName={member().name}
                          />
                          <If when={props.phone}>
                            <SwarmUsageBadge
                              testID={`swarm-member-usage-${member().name}`}
                              usage={member().usage}
                            />
                          </If>
                        </View>
                      </If>
                    </View>

                    <If when={props.wide}>
                      <View
                        style={{
                          ...row,
                          gap: space[8],
                          flexShrink: 1,
                          minWidth: 0,
                        }}
                      >
                        <MemberBranchTag
                          branch={member().branch}
                          memberName={member().name}
                        />
                        <MemberRuntimeTag
                          runtime={member().runtime}
                          model={member().model}
                        />
                      </View>
                    </If>

                    <If when={!props.phone}>
                      <SwarmUsageBadge
                        testID={`swarm-member-usage-${member().name}`}
                        usage={member().usage}
                      />
                    </If>

                    <If when={member().posts > 0}>
                      <View
                        accessibilityLabel={uiText("swarmMemberPosts", {
                          count: member().posts,
                        })}
                        style={{ ...row, gap: space[4], flexShrink: 0 }}
                      >
                        <Icon name="chat" size={icon.sm} tone="muted" />
                        <Label
                          variant="caption"
                          tone="muted"
                          style={tabularStyle}
                        >
                          {member().posts}
                        </Label>
                      </View>
                    </If>
                  </View>

                  <If when={!canHover && canOpen()}>
                    <Button
                      icon="right"
                      iconOnly
                      tone="ghost"
                      size={props.phone ? control.touch : control.sm}
                      label={uiText("swarmOpenMemberChat", {
                        name: member().name,
                      })}
                      tooltip={
                        props.phone
                          ? undefined
                          : uiText("swarmOpenMemberChat", {
                              name: member().name,
                            })
                      }
                      onPress={() => {
                        props.onOpenConversation(member().conversationId);
                      }}
                    />
                  </If>

                  <If when={showKill()}>
                    <Button
                      testID={`swarm-kill-${member().name}`}
                      icon="close"
                      iconOnly
                      tone="ghost"
                      size={props.phone ? control.touch : control.sm}
                      label={uiText("swarmKillMember", {
                        name: member().name,
                      })}
                      tooltip={
                        props.phone
                          ? undefined
                          : uiText("swarmKillMember", {
                              name: member().name,
                            })
                      }
                      onPress={() => {
                        killError.set("");
                        killTarget.set(member().name);
                      }}
                    />
                  </If>
                </View>
              </View>
            );
          }}
        </Each>
      </SmoothScroll>

      <If when={killTarget()}>
        {(targetName) => (
          <ConfirmDialog
            title={uiText("swarmKillConfirmTitle", { name: targetName() })}
            description={uiText("swarmKillConfirmBody", {
              name: targetName(),
            })}
            confirmLabel={uiText("swarmKillConfirm")}
            tone="danger"
            phone={props.phone}
            busy={killing()}
            error={killError()}
            onConfirm={() => {
              void runKill(targetName());
            }}
            onClose={() => {
              killTarget.set(null);
              killError.set("");
            }}
          />
        )}
      </If>
    </View>
  );
}
