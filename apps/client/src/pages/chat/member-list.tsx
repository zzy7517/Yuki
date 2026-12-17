import { changeGoal, goalDetail, type Goal } from "./native-goal";
import { ChildSessions } from "./children";
import type {
  ConversationInfo,
  ConversationMemberUsage,
  ConversationUsage,
  GenerationRate,
  GlobalLeaderView,
  MemberSpend,
  MemberView,
} from "@eta/client-contracts";
import { displaySpend } from "@eta/client-contracts";
import { computed, effect, reduceMotion, signal, untracked, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  Label,
  row,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { useContextUsage } from "../../components/context-ring";
import { hint } from "../../components/controls";
import { EmptyState } from "../../components/empty-state";
import { fade, motion, passing } from "../../components/motion";
import { RollingNumber } from "../../components/rolling-number";
import { StatusDot } from "../../components/status-dot";
import { showToast } from "../../components/toast";
import {
  avatar,
  control,
  icon,
  sizes,
  space,
  weight,
} from "../../components/tokens";
import { formatLocale, uiText } from "../../i18n";
import { hasLeader, occupiedElsewhere } from "../../services/conversation-kind";
import {
  exactTokens,
  formatConversationUsageLine,
  formatCost,
  formatHitRateValue,
  formatUsd,
  hitRateValue,
} from "../../usage";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { activeReply, memberStatus } from "./member-status";
import { MemberStepsLedger, MemberStepsToggle } from "./member-steps";

/**
 * The project's Leader at the head of a project chat's members: every chat of the project
 * answers with them, so they are changed in the project's settings, not here.
 */
function LeaderRow(props: { leaderId: string | null; onChange?: () => void }) {
  const host = useHost();
  const c = colors();
  const name = () =>
    props.leaderId
      ? (host.agent(props.leaderId)?.name ?? props.leaderId)
      : uiText("leaderUnset");
  return (
    <View
      testID="leader-row"
      style={{
        ...row,
        alignItems: "center",
        gap: space[8],
        paddingHorizontal: space[12],
        paddingVertical: space[8],
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
    >
      <If when={props.leaderId}>{(id) => <MemberFace agentId={id()} />}</If>
      <If when={!props.leaderId}>
        <View style={{ width: avatar.lg, height: avatar.lg, flexShrink: 0 }} />
      </If>
      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <Label variant="small" weight={weight.medium} lines={1}>
          {name()}
        </Label>
        <Label variant="caption" tone="muted" lines={1}>
          {uiText("leader")}
        </Label>
      </View>
      <If when={props.onChange}>
        <Button
          label={uiText("leaderChangeInSettings")}
          tone="ghost"
          labelTone="muted"
          size={control.sm}
          onPress={() => props.onChange?.()}
        />
      </If>
    </View>
  );
}

/**
 * A free chat as the global Leader's door: the one chat whose agent coordinates across
 * projects. Set and unset from here; which chat is the door is said while another one is.
 */
function GlobalLeaderRow(props: {
  info?: ConversationInfo;
  global: GlobalLeaderView | null | undefined;
}) {
  const host = useHost();
  const c = colors();
  const busy = signal(false);
  const mine = () => props.global?.conversationId === props.info?.id;
  const entry = () => props.global?.conversationId;
  const can = () => host.can("conversations.setGlobalLeader");
  function set(conversationId: string | null) {
    if (busy() || !can()) return;
    busy.set(true);
    void host
      .call("conversations", "setGlobalLeader", { conversationId })
      .catch((problem: unknown) => {
        showToast({
          title: uiText("globalLeaderFailed"),
          body: problemText(problem, host.names),
          tone: "red",
        });
      })
      .finally(() => busy.set(false));
  }
  return (
    <View
      testID="global-leader-row"
      style={{
        paddingHorizontal: space[12],
        paddingVertical: space[8],
        gap: space[8],
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
    >
      <Label variant="caption" tone="muted">
        {props.global
          ? uiText("globalLeaderIs", {
              name:
                host.conversation(entry())?.name ??
                host.agent(props.global?.agentId)?.name ??
                uiText("agent"),
            })
          : uiText("globalLeaderEntry")}
      </Label>
      <If when={can()}>
        <View>
          <Button
            label={uiText(mine() ? "globalLeaderUnset" : "globalLeaderSet")}
            tone="ghost"
            labelTone="muted"
            size={control.sm}
            busy={busy()}
            disabled={!mine() && !host.conversation(props.info?.id)}
            onPress={() => set(mine() ? null : (props.info?.id ?? null))}
          />
        </View>
      </If>
    </View>
  );
}

/** Labels for the one shared conversation usage line (`src/usage/format.ts`). */
const usageLabels = () => ({
  tok: (count: string) => uiText("usageTok", { count }),
  unpriced: (count: string) => uiText("usageUnpricedCount", { count }),
  cacheHit: (rate: string) => uiText("usageCacheHitShort", { rate }),
  locale: formatLocale(),
});

export function ConversationMembers(props: {
  members: MemberView[];
  group: boolean;
  info?: ConversationInfo;
  /** Who a message that names nobody goes to: the project's Leader, or a free chat's agent. */
  leaderId?: string | null;
  /** Opens a project's settings, where its Leader is changed. */
  onManageProject?: (projectId: string) => void;
  expandedSession: string;
  onToggleSteps: (session: string) => void;
  onInvite: () => void;
  onRemove: (agentId: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const elsewhere = computed(() =>
    occupiedElsewhere(host, props.info?.projectId, props.info?.id),
  );
  const busy = (member: MemberView) =>
    activeReply(member.status) || elsewhere().has(member.agentId);
  const leaderHost = () => hasLeader(host);
  /**
   * This host says how the chat is placed; an older host's is read by where it sits. Until the
   * chat's own facts arrive it is not taken for a free chat: the global Leader's door would show
   * for a moment on every project's chat.
   */
  const free = () =>
    props.info
      ? props.info.type
        ? props.info.type === "free"
        : !projectOf(props.info.projectId)
      : false;
  const projectChat = () => !!props.info && !free();
  const isLeader = (id: string) =>
    leaderHost() && projectChat() && id === props.leaderId;
  const leaderParticipated = () =>
    props.members.some((member) => isLeader(member.agentId));
  function projectOf(id: string | undefined) {
    return id ? host.projects().find((entry) => entry.id === id) : undefined;
  }
  /**
   * Whether members can be invited. A general chat lives in its one agent's own directory, where
   * nobody else's session runs: the host would refuse anyone, so the way in is not offered there.
   * On this host's version nobody is invited anywhere: a chat has no members, only agents that
   * can be named.
   */
  const canInvite = () =>
    props.group &&
    !leaderHost() &&
    projectOf(props.info?.projectId)?.kind !== "agent_home";
  /** The global Leader's door, as the host has it (this version's host). */
  const globalLeader = () =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader");
  const convUsage = () =>
    props.info
      ? (host.section<ConversationUsage | null>(
          `conversations.${props.info.id}`,
          "usage",
        ) ?? undefined)
      : undefined;
  const convUsageLine = (u: ConversationUsage) =>
    formatConversationUsageLine(u, usageLabels());
  const convUsageHint = (u: ConversationUsage) => {
    const locale = formatLocale();
    const lines = [
      uiText("usageBreakdown", {
        input: exactTokens(u.input, locale),
        output: exactTokens(u.output, locale),
        cache: exactTokens(u.cacheRead + u.cacheWrite, locale),
      }),
    ];
    if (u.cost !== null && u.cost > 0) {
      lines.push(
        `${uiText("usageCost")}: ${formatCost(u.cost, u.unpriced, locale)}`,
      );
    }
    if (u.cacheSavings !== undefined && u.cacheSavings > 0) {
      lines.push(
        `${uiText("usageCacheSavings")}: ${formatUsd(u.cacheSavings, { locale })}`,
      );
    }
    if (u.unpriced > 0) {
      lines.push(uiText("usageUnpricedCount", { count: String(u.unpriced) }));
    }
    return lines.join("\n");
  };
  const memberUsageOf = (
    agentId: string,
  ): ConversationMemberUsage | undefined =>
    convUsage()?.members?.find((m) => m.agentId === agentId);
  return (
    <>
      {/* Who answers by default, and where that is changed. */}
      <If when={leaderHost() && projectChat() && !leaderParticipated()}>
        <LeaderRow
          leaderId={props.leaderId ?? null}
          onChange={
            props.onManageProject && props.info
              ? () => props.onManageProject?.(props.info!.projectId)
              : undefined
          }
        />
      </If>
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          height: sizes.sectionHeader,
          paddingHorizontal: space[12],
          borderBottomWidth: 1,
          borderColor: c().border,
        }}
      >
        <Label variant="small" tone="muted">
          {uiText(
            // A project's chat keeps who took part as history; it has no members to count.
            leaderHost() && projectChat()
              ? "participantsHistory"
              : props.members.length === 1
                ? "oneConversationMember"
                : "conversationMembers",
            {
              count: props.members.length,
            },
          )}
        </Label>
        <If when={leaderParticipated() && props.onManageProject}>
          <Button
            label={uiText("leaderChangeInSettings")}
            tone="ghost"
            labelTone="muted"
            size={control.sm}
            onPress={() => props.onManageProject?.(props.info!.projectId)}
          />
        </If>
        <If when={canInvite()}>
          <Button
            label={uiText("invite2")}
            tone="ghost"
            labelTone="muted"
            disabled={props.info?.archived}
            onPress={props.onInvite}
          />
        </If>
      </View>
      <If when={leaderHost() && free()}>
        <GlobalLeaderRow info={props.info} global={globalLeader()} />
      </If>
      {/* What an agent learns here is known in the project's other topics too, except in a
          topic forked from a reply. */}
      <If when={leaderHost() && projectChat() ? props.info : undefined}>
        {(info) => (
          <View
            testID="shared-context-note"
            style={{
              paddingHorizontal: space[12],
              paddingVertical: space[8],
              gap: space[4],
              borderBottomWidth: 1,
              borderColor: c().border,
            }}
          >
            <Label variant="caption" tone="muted">
              {uiText(
                info().ownContext ? "ownContextNote" : "sharedContextNote",
              )}
            </Label>
          </View>
        )}
      </If>
      <If when={convUsage()}>
        {(u) => (
          <View
            tooltip={hint(convUsageHint(u()), c)}
            style={{
              ...row,
              justifyContent: "space-between",
              paddingHorizontal: space[12],
              paddingVertical: space[4],
              borderBottomWidth: 1,
              borderColor: c().border,
            }}
          >
            <Label variant="caption" tone="muted">
              {uiText("usageChatTotal")}
            </Label>
            <Label variant="caption" tone="muted" lines={1}>
              {convUsageLine(u())}
            </Label>
          </View>
        )}
      </If>
      <If when={!props.members.length}>
        <EmptyState
          size="row"
          status="empty"
          loading={null}
          error={null}
          empty={{
            // A project's chat has no members to wait for: its line says who has answered.
            title: uiText(
              leaderHost() && projectChat()
                ? "noParticipantsYet"
                : "noMembersYet",
            ),
            actions:
              canInvite() && !props.info?.archived
                ? [{ label: uiText("invite2"), onPress: props.onInvite }]
                : undefined,
          }}
          style={{ paddingHorizontal: space[12], paddingVertical: space[12] }}
        />
      </If>
      <Each of={props.members} key={(entry) => entry.agentId}>
        {(entry) => (
          <View
            testID={`participant-${entry().agentId}`}
            style={{ borderBottomWidth: 1, borderColor: c().border }}
          >
            <View
              style={{
                ...row,
                alignItems: "flex-start",
                paddingVertical: space[8],
                paddingHorizontal: space[12],
                gap: space[8],
              }}
            >
              <MemberFace agentId={entry().agentId} />
              <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                <View style={{ ...row, gap: space[4], minWidth: 0 }}>
                  <Label lines={1} style={{ flexShrink: 1, minWidth: 0 }}>
                    {host.agent(entry().agentId)?.name ?? uiText("agent")}
                  </Label>
                  <If when={isLeader(entry().agentId)}>
                    <Label variant="caption" tone="muted">
                      {uiText("leader")}
                    </Label>
                  </If>
                  <StatusDot
                    color={busy(entry()) ? c().blue : c().muted}
                    opacity={busy(entry()) ? 1 : 0.4}
                  />
                  <Label
                    variant="caption"
                    tone="muted"
                    lines={1}
                    style={{ flexShrink: 1, minWidth: 0 }}
                  >
                    {memberStatus(
                      entry().status,
                      elsewhere().get(entry().agentId),
                    )}
                  </Label>
                  <If
                    when={
                      entry().status === "working" ? entry().sessionId : null
                    }
                  >
                    {(session) => <MemberRate session={session()} />}
                  </If>
                </View>
                <If
                  when={entry().sessionId}
                  else={
                    <If when={!leaderHost() || !projectChat()}>
                      <Label variant="caption" tone="muted" lines={1}>
                        {uiText("memberNoConversation")}
                      </Label>
                    </If>
                  }
                >
                  {(session) => (
                    <>
                      <MemberStats
                        session={session()}
                        model={host.agent(entry().agentId)?.model}
                        direct={
                          !props.info?.type
                            ? props.members.length === 1
                            : free()
                        }
                        memberUsage={memberUsageOf(entry().agentId)}
                      />
                      <NativeGoal
                        session={session()}
                        archived={!!props.info?.archived}
                      />
                      <MemberStepsToggle
                        session={session()}
                        open={props.expandedSession === session()}
                        onToggle={() => props.onToggleSteps(session())}
                      />
                      <ChildSessions session={session()} />
                    </>
                  )}
                </If>
              </View>
              {/* On this host's version a chat has no members to seat or remove: those who took
                  part are history, and the Leader is the project's. */}
              <If
                when={
                  !leaderHost() &&
                  props.group &&
                  props.members.length > 1 &&
                  props.info
                }
              >
                <ActionMenu
                  label={uiText("memberActions", {
                    name: host.agent(entry().agentId)?.name ?? uiText("agent"),
                  })}
                  triggerStyle={{
                    minWidth: icon.md,
                    width: icon.md,
                    height: space[24],
                    paddingHorizontal: 0,
                  }}
                >
                  <ActionItem
                    label={uiText("makeSteward")}
                    disabled={
                      props.info?.stewardId === entry().agentId ||
                      props.info?.archived
                    }
                    onSelect={() =>
                      void host.action(() =>
                        host.call("conversations", "setSteward", {
                          conversationId: props.info!.id,
                          agentId: entry().agentId,
                        }),
                      )
                    }
                  />
                  <ActionItem
                    label={uiText("removeMember")}
                    disabled={props.members.length <= 1 || props.info?.archived}
                    onSelect={() => props.onRemove(entry().agentId)}
                  />
                </ActionMenu>
              </If>
            </View>
            <If
              when={
                entry().sessionId && props.expandedSession === entry().sessionId
              }
            >
              <MemberStepsLedger session={entry().sessionId!} />
            </If>
          </View>
        )}
      </Each>
    </>
  );
}

/**
 * A member's face in a fixed slot. The context is not ringed around it any more: how full it is
 * reads in words on the line under the name (`MemberStats`), as docs/DESIGN.md §17 has the
 * right panel.
 */
function MemberFace(props: { agentId: string }) {
  return (
    <View
      testID="member-face"
      style={{
        width: avatar.lg,
        height: avatar.lg,
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <AgentFace id={props.agentId} size={avatar.md} />
    </View>
  );
}

/**
 * How fast a working member's model writes: the estimate of the generation in flight, else the
 * last generation's measured rate. Its digits roll to each new value (`RollingNumber`); assistive
 * technologies read the whole value.
 */
function MemberRate(props: { session: string }) {
  const host = useHost();
  const c = colors();
  const rate = () =>
    host.section<GenerationRate | null>(`sessions.${props.session}`, "rate");
  return (
    <If when={rate()}>
      {(current) => {
        const estimate = () => current().basis === "estimate";
        const value = () => Math.round(current().tokensPerSec);
        // The unit around the number, as the message places it.
        const [before, after] = uiText("memberRate", { rate: "\u0000" }).split(
          "\u0000",
        );
        const shown = passing();
        void shown.play(fade(1, motion.counter.appear), true);
        // The `≈` stays while it fades out once the rate is measured.
        const mark = passing();
        let wanted = untracked(estimate);
        const marked = signal(wanted);
        effect(() => {
          if (estimate() === wanted) return;
          wanted = estimate();
          if (wanted) {
            marked.set(true);
            void mark.play(fade(1, motion.counter.appear), true);
          } else if (untracked(reduceMotion)) marked.set(false);
          else
            void mark
              .play(fade(0, motion.counter.appear))
              .then(({ finished }) => finished && !wanted && marked.set(false));
        });
        return (
          <View
            testID={`rate:${props.session}`}
            accessibilityLabel={uiText(
              estimate() ? "memberRateAbout" : "memberRate",
              { rate: String(value()) },
            )}
            tooltip={hint(
              uiText(estimate() ? "memberRateEstimate" : "memberRateMeasured"),
              c,
            )}
            style={{ ...row, gap: space[4], flexShrink: 0, ...shown.style() }}
          >
            <Label variant="caption" tone="muted">
              ·
            </Label>
            <View accessibilityElementsHidden style={{ ...row, flexShrink: 0 }}>
              <If when={marked()}>
                <View style={mark.style()}>
                  <Label variant="caption" tone="muted" mono>
                    ≈
                  </Label>
                </View>
              </If>
              <If when={before}>
                <Label variant="caption" tone="muted" mono>
                  {before}
                </Label>
              </If>
              <RollingNumber value={value()} variant="caption" tone="muted" />
              <Label variant="caption" tone="muted" mono>
                {after}
              </Label>
            </View>
          </View>
        );
      }}
    </If>
  );
}

function NativeGoal(props: { session: string; archived: boolean }) {
  const host = useHost();
  const goal = () =>
    host.section<Goal | null>("sessions." + props.session, "nativeGoal");
  const busy = signal(false);
  function change(action: "pause" | "resume" | "clear") {
    const current = goal();
    if (!current || busy()) return;
    busy.set(true);
    void host
      .action(() => changeGoal(host, props.session, current, action))
      .finally(() => busy.set(false));
  }
  return (
    <If when={goal()}>
      {(current) => (
        <View style={{ gap: space[2], paddingVertical: space[4] }}>
          <Label variant="small">
            {uiText("nativeGoal", { objective: current().objective })}
          </Label>
          <Label variant="caption" tone="muted">
            {goalDetail(current())}
          </Label>
          <If when={!props.archived}>
            <View style={{ ...row, gap: space[4], flexWrap: "wrap" }}>
              <If
                when={
                  host.can("sessions.setGoal") &&
                  ["paused", "active"].includes(current().status)
                }
              >
                <Button
                  label={uiText(
                    current().status === "paused" ? "resume" : "pause",
                  )}
                  size={control.sm}
                  tone="ghost"
                  disabled={busy()}
                  onPress={() =>
                    change(current().status === "paused" ? "resume" : "pause")
                  }
                />
              </If>
              <If when={host.can("sessions.clearGoal")}>
                <Button
                  label={uiText("clearGoal")}
                  size={control.sm}
                  tone="ghost"
                  disabled={busy()}
                  onPress={() => change("clear")}
                />
              </If>
            </View>
          </If>
        </View>
      )}
    </If>
  );
}

function MemberStats(props: {
  session: string;
  model?: string | null;
  direct?: boolean;
  /** Per-member cumulative usage from `conversations.<id>.usage.members`. */
  memberUsage?: ConversationMemberUsage;
}) {
  const host = useHost();
  const c = colors();
  const target = () => `sessions.${props.session}`;
  const context = useContextUsage(() => props.session);
  const spend = (key: keyof MemberSpend) =>
    displaySpend(
      host.section<MemberSpend>(target(), "spend")?.[key],
      formatLocale(),
    );
  const model = () =>
    host.section<{ id: string }>(target(), "model")?.id ??
    props.model ??
    uiText("defaultModel");
  const spent = () => {
    const mu = props.memberUsage;
    if (mu !== undefined && mu.requests > 0) {
      const summary = formatConversationUsageLine(mu, usageLabels());
      return uiText("usageSpendLabel") + " " + summary;
    }
    return uiText("memberUsage", {
      input: spend("input"),
      output: spend("output"),
      cache: spend("cache"),
    });
  };
  const spentTooltip = () => {
    const mu = props.memberUsage;
    if (mu === undefined || mu.requests === 0) return model();
    const locale = formatLocale();
    const parts = [
      model(),
      uiText("usageBreakdown", {
        input: exactTokens(mu.input, locale),
        output: exactTokens(mu.output, locale),
        cache: exactTokens(mu.cacheRead + mu.cacheWrite, locale),
      }),
    ];
    const hit = hitRateValue(mu.cacheReportedRead, mu.cacheReportedPrompt);
    if (hit !== null) {
      parts.push(`${uiText("usageCacheHitRate")}: ${formatHitRateValue(hit)}`);
    }
    return parts.join("\n");
  };
  /** How full the context is, said whole for assistive technologies and a hover. */
  const reading = () => {
    const current = context();
    return current && uiText("contextRing", { detail: current.detail });
  };
  return (
    <View style={{ minWidth: 0, gap: space[2] }}>
      <If when={context()}>
        {(current) => (
          <View
            role="text"
            accessible
            accessibilityLabel={reading() ?? uiText("contextRead")}
            tooltip={hint(reading(), c)}
            style={{ ...row, gap: space[4] }}
          >
            <Label variant="caption" tone="muted">
              {uiText("usageContextLabel")}
            </Label>
            <Label variant="caption">{current().shortLabel}</Label>
          </View>
        )}
      </If>
      <If when={!props.direct}>
        <View tooltip={hint(spentTooltip(), c)}>
          <Label variant="caption" tone="muted">
            {spent()}
          </Label>
        </View>
      </If>
    </View>
  );
}
