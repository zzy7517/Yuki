import type {
  ConversationInfo,
  ConversationMemberUsage,
  ConversationUsage,
  GlobalLeaderView,
  MemberView,
} from "@eta/client-contracts";
import type { JSX } from "nsh";
import type { TextVariant } from "../../components";
import { computed, View } from "nsh";
import {
  Button,
  Caption,
  colors,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { useContextUsage } from "../../components/context-ring";
import { EmptyState } from "../../components/empty-state";
import { CloseButton } from "../../components/navigation-buttons";
import { StatusDot } from "../../components/status-dot";
import {
  avatar,
  control,
  icon,
  opacity,
  space,
  weight,
} from "../../components/tokens";
import { formatLocale, uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { taskInProject } from "../../services/bindings";
import { hasLeader, occupiedElsewhere } from "../../services/conversation-kind";
import { problemText } from "../../services/problem-text";
import { useFeatures } from "../../services/features";
import { useLoadState } from "../../services/load-status";
import { formatConversationUsageLine } from "../../usage";
import { showToast } from "../../components/toast";
import { statusName, TaskGlyph } from "../tasks/status";
import { memberStatus } from "./member-status";
import { SubtaskProgress, SubtaskToggle } from "./panel-tasks";
import { needingYou, setParentOpen, taskRoots, treeRows } from "./panel-tree";

/**
 * A phone's conversation info sheet: the group's members and its tasks in one list.
 */
/** A task's row, and a row with a second line (a member). */
const rowHeight = { task: 48, twoLine: 52 } as const;
/** Max width of a member's cumulative spend summary at the trailing end of its phone row. */
const memberUsageWidth = 168;
/** An empty section's card, in from the edge as the rows are, with room above and below it. */
const infoEmpty = {
  paddingHorizontal: space[16],
  paddingVertical: space[12],
};

export function PhoneConversationInfo(props: {
  id: string;
  name: string;
  /** Where the group works: one line a project, in its order. */
  projects: string[];
  members: MemberView[];
  /** The chat as the host says of it (this version's host). */
  info?: ConversationInfo;
  /** Who a message that names nobody goes to. */
  leaderId?: string | null;
  /** Opens a project's settings, where its Leader is changed. */
  onManageProject?: (projectId: string) => void;
  onClose: () => void;
  onInspect: (value: { id: string; session: string }) => void;
  onTask: (id: string) => void;
}) {
  const host = useHost();
  const leaderHost = () => hasLeader(host);
  // Not taken for a free chat until the chat's own facts arrive (the Leader version's rows would
  // flash on a project's chat).
  const free = () => props.info?.type === "free";
  const projectChat = () => !!props.info && !free();
  const isLeader = (id: string) =>
    leaderHost() && projectChat() && id === props.leaderId;
  const leaderParticipated = () =>
    props.members.some((member) => isLeader(member.agentId));
  const globalLeader = () =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader");
  const setGlobalLeader = (conversationId: string | null) =>
    void host
      .call("conversations", "setGlobalLeader", { conversationId })
      .catch((problem: unknown) => {
        showToast({
          title: uiText("globalLeaderFailed"),
          body: problemText(problem, host.names),
          tone: "red",
        });
      });
  // The tasks are drawn where the host has them, and only then asked for.
  const features = useFeatures();
  const tasksLoad = useLoadState({
    targets: () => (features.tasks() ? ["tasks"] : []),
  });
  const c = colors();
  const convUsage = () =>
    host.section<ConversationUsage | null>(
      `conversations.${props.id}`,
      "usage",
    ) ?? undefined;
  const usageLabels = () => ({
    tok: (count: string) => uiText("usageTok", { count }),
    unpriced: (count: string) => uiText("usageUnpricedCount", { count }),
    cacheHit: (rate: string) => uiText("usageCacheHitShort", { rate }),
    locale: formatLocale(),
  });
  const convUsageLine = (u: ConversationUsage) =>
    formatConversationUsageLine(u, usageLabels());
  const memberUsageOf = (
    agentId: string,
  ): ConversationMemberUsage | undefined =>
    convUsage()?.members?.find((member) => member.agentId === agentId);
  const elsewhere = computed(() =>
    occupiedElsewhere(host, props.info?.projectId, props.id),
  );
  const projectScope = () =>
    props.info?.type === "project" && props.info.isMain
      ? props.info.projectId
      : undefined;
  const tasks = () => {
    const projectId = projectScope();
    return host
      .tasks()
      .filter(
        (task) =>
          !task.archivedAt &&
          (projectId
            ? taskInProject(task, projectId)
            : task.conversationId === props.id),
      );
  };
  // Parents folded over their subtasks, as the Context tab lists them.
  const tree = () => {
    const { roots, revealed } = taskRoots(tasks(), host.tasks());
    return {
      count: roots.length,
      rows: treeRows(
        roots.sort((a, b) => a.number - b.number),
        revealed,
        host.tasks(),
      ),
    };
  };
  return (
    <View style={grow}>
      <View
        style={{
          ...row,
          height: control.touch,
          paddingLeft: space[16],
          paddingRight: space[8],
          flexShrink: 0,
        }}
      >
        <View style={{ flex: 1, minWidth: 0 }}>
          <Label weight={weight.strong} lines={1}>
            {props.name}
          </Label>
          <Each of={props.projects} key={(one) => one}>
            {(one) => (
              <Label variant="caption" tone="muted" lines={1}>
                {one()}
              </Label>
            )}
          </Each>
        </View>
        <CloseButton
          size={control.lg}
          iconSize={icon.md}
          onPress={props.onClose}
        />
      </View>
      <SmoothScroll style={grow} scrollbar={false}>
        <If when={convUsage()}>
          {(u) => (
            <View
              style={{
                ...row,
                justifyContent: "space-between",
                paddingHorizontal: space[16],
                paddingVertical: space[8],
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
        <If when={leaderHost() && projectChat() && !leaderParticipated()}>
          <InfoRow
            testID="info-leader-row"
            height={rowHeight.twoLine}
            title={
              props.leaderId
                ? (host.agent(props.leaderId)?.name ?? props.leaderId)
                : uiText("leaderUnset")
            }
            titleVariant="body"
            detail={uiText("leader")}
            trailing={
              props.onManageProject ? (
                <Button
                  label={uiText("leaderChangeInSettings")}
                  tone="ghost"
                  labelTone="muted"
                  size={control.sm}
                  onPress={() =>
                    props.onManageProject?.(props.info?.projectId ?? "")
                  }
                />
              ) : undefined
            }
          >
            <View
              style={{
                width: space[32],
                height: space[32],
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,
              }}
            >
              <If when={props.leaderId}>
                {(id) => <AgentFace id={id()} size={avatar.md} />}
              </If>
            </View>
          </InfoRow>
        </If>
        <Section
          label={uiText(
            leaderHost() && projectChat() ? "participantsHistory" : "members",
          )}
          count={props.members.length}
          first
        >
          <View style={{ flex: 1 }} />
          <If when={leaderParticipated() && props.onManageProject}>
            <Button
              label={uiText("leaderChangeInSettings")}
              tone="ghost"
              labelTone="muted"
              size={control.sm}
              onPress={() => props.onManageProject?.(props.info!.projectId)}
            />
          </If>
        </Section>
        <If when={leaderHost() && projectChat()}>
          <View
            style={{
              paddingHorizontal: space[16],
              paddingVertical: space[8],
              borderBottomWidth: 1,
              borderColor: c().border,
            }}
          >
            <Label variant="caption" tone="muted">
              {uiText(
                props.info?.ownContext ? "ownContextNote" : "sharedContextNote",
              )}
            </Label>
          </View>
        </If>
        <If
          when={
            leaderHost() && free() && host.can("conversations.setGlobalLeader")
          }
        >
          <View
            style={{
              paddingHorizontal: space[16],
              paddingVertical: space[8],
              gap: space[8],
              borderBottomWidth: 1,
              borderColor: c().border,
            }}
          >
            <Label variant="caption" tone="muted">
              {globalLeader()
                ? uiText("globalLeaderIs", {
                    name:
                      host.conversation(globalLeader()?.conversationId)?.name ??
                      host.agent(globalLeader()?.agentId)?.name ??
                      uiText("agent"),
                  })
                : uiText("globalLeaderEntry")}
            </Label>
            <Button
              label={uiText(
                globalLeader()?.conversationId === props.id
                  ? "globalLeaderUnset"
                  : "globalLeaderSet",
              )}
              tone="ghost"
              labelTone="muted"
              size={control.sm}
              onPress={() =>
                setGlobalLeader(
                  globalLeader()?.conversationId === props.id ? null : props.id,
                )
              }
            />
          </View>
        </If>
        <Each of={props.members} key={(member) => member.agentId}>
          {(member) => (
            <MemberRow
              member={member()}
              leader={isLeader(member().agentId)}
              elsewhere={elsewhere().get(member().agentId)}
              usage={
                props.members.length > 1
                  ? memberUsageOf(member().agentId)
                  : undefined
              }
              onInspect={(session) =>
                props.onInspect({ id: member().agentId, session })
              }
            />
          )}
        </Each>
        <If when={!props.members.length}>
          <EmptyState
            size="row"
            status="empty"
            loading={null}
            error={null}
            empty={{
              title: uiText(
                leaderHost() && projectChat()
                  ? "noParticipantsYet"
                  : "noMembersYet",
              ),
            }}
            style={infoEmpty}
          />
        </If>
        <If when={features.tasks()}>
          <Section
            label={uiText(
              projectScope()
                ? "projectTasksLabel"
                : props.info?.type === "project"
                  ? "chatTasksLabel"
                  : "tasks2",
            )}
            count={tree().count}
          />
          <If when={!tree().rows.length}>
            <EmptyState
              size="row"
              status={tasksLoad.shown()}
              loading={uiText("loadingTasks")}
              error={{
                title: uiText("tasksDidNotLoad"),
                retry: tasksLoad.retry,
                retrying: tasksLoad.retrying(),
              }}
              empty={{ title: uiText("noTasksYet") }}
              style={infoEmpty}
            />
          </If>
          <Each of={tree().rows} key={(entry) => entry.task.id}>
            {(entry) => (
              <InfoRow
                height={rowHeight.task}
                // Under the parent's title: its mark and the row's gap, a step per level.
                indent={entry().depth * (icon.md + space[12])}
                title={`#${entry().task.number} ${entry().task.title}`}
                detail={
                  entry().depth ? statusName(entry().task.status) : undefined
                }
                onPress={() => props.onTask(entry().task.id)}
                trailing={
                  entry().parent ? (
                    <>
                      <If
                        when={
                          !entry().open &&
                          needingYou(entry().task, host.tasks())
                        }
                      >
                        <StatusDot color={c().warning} />
                      </If>
                      <SubtaskProgress task={entry().task} />
                      <SubtaskToggle
                        task={entry().task}
                        open={entry().open}
                        size={control.touch}
                        onToggle={() =>
                          setParentOpen(entry().task.id, !entry().open)
                        }
                      />
                    </>
                  ) : undefined
                }
              >
                <TaskGlyph status={entry().task.status} size={icon.md} />
              </InfoRow>
            )}
          </Each>
        </If>
      </SmoothScroll>
    </View>
  );

  function Section(section: {
    label: string;
    count: number;
    first?: boolean;
    children?: JSX.Element;
  }) {
    return (
      <View
        style={{
          ...row,
          height: space[32],
          gap: space[4],
          paddingHorizontal: space[16],
          flexShrink: 0,
          backgroundColor: c().selected,
          borderTopWidth: section.first ? 1 : 0,
          borderBottomWidth: section.first ? 0 : 1,
          borderColor: c().border,
        }}
      >
        <Caption text={section.label} />
        <Label variant="caption" tone="muted">
          {section.count}
        </Label>
        {section.children}
      </View>
    );
  }
}

/**
 * A member in the sheet: its face, its status with how full its context is beside it in words
 * (there is no ring to read on a phone, and no hover to ask), and what it has spent so far in
 * this chat (tokens, cost, cache hit), apart from the context reading.
 */
function MemberRow(props: {
  leader: boolean;
  member: MemberView;
  elsewhere: { name: string } | null | undefined;
  usage: ConversationMemberUsage | undefined;
  onInspect: (session: string) => void;
}) {
  const host = useHost();
  const usage = useContextUsage(() => props.member.sessionId ?? undefined);
  const locale = formatLocale();
  const detail = () => {
    const state = memberStatus(props.member.status, props.elsewhere);
    const status = props.leader ? `${uiText("leader")} · ${state}` : state;
    const current = usage();
    return current
      ? `${status} · ${current.label === "N/A" ? current.detail : current.label}`
      : status;
  };
  const spent = () => {
    const mu = props.usage;
    if (mu === undefined || mu.requests === 0) return undefined;
    return `${uiText("usageSpendLabel")} ${formatConversationUsageLine(mu, {
      tok: (count: string) => uiText("usageTok", { count }),
      unpriced: (count: string) => uiText("usageUnpricedCount", { count }),
      cacheHit: (rate: string) => uiText("usageCacheHitShort", { rate }),
      locale,
    })}`;
  };
  const trailing = () => {
    const text = spent();
    if (text === undefined) return undefined;
    return (
      <Label
        variant="caption"
        tone="muted"
        lines={1}
        style={{ maxWidth: memberUsageWidth }}
      >
        {text}
      </Label>
    );
  };
  return (
    <InfoRow
      testID={`info-member-${props.member.agentId}`}
      height={rowHeight.twoLine}
      title={host.agent(props.member.agentId)?.name ?? uiText("agent")}
      titleVariant="body"
      detail={detail()}
      trailing={trailing()}
      onPress={
        props.member.sessionId
          ? () => props.onInspect(props.member.sessionId!)
          : undefined
      }
    >
      <View
        style={{
          width: space[32],
          height: space[32],
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <AgentFace id={props.member.agentId} size={avatar.md} />
      </View>
    </InfoRow>
  );
}

function InfoRow(props: {
  height: number;
  title: string;
  titleVariant?: TextVariant;
  detail?: string;
  children: JSX.Element;
  onPress?: () => void;
  /** How far in it starts, for a subtask under its parent. */
  indent?: number;
  /** In place of the chevron. */
  trailing?: JSX.Element | undefined;
  testID?: string;
}) {
  const c = colors();
  return (
    <View
      testID={props.testID}
      role="button"
      accessibilityLabel={props.title}
      onPress={() => props.onPress?.()}
      hoverStyle={props.onPress ? { backgroundColor: c().selected } : undefined}
      style={{
        ...row,
        height: props.height,
        gap: space[12],
        paddingLeft: space[16] + (props.indent ?? 0),
        paddingRight: space[12],
        flexShrink: 0,
        borderBottomWidth: 1,
        borderColor: c().border,
        cursor: props.onPress ? "pointer" : "default",
      }}
    >
      {props.children}
      <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
        <Label variant={props.titleVariant ?? "small"} lines={1}>
          {props.title}
        </Label>
        <If when={props.detail}>
          <Label variant="caption" tone="muted" lines={1}>
            {props.detail}
          </Label>
        </If>
      </View>
      <If
        when={props.trailing}
        else={
          <View style={{ opacity: opacity.disabled }}>
            <Icon name="right" size={icon.md} />
          </View>
        }
      >
        <View style={{ ...row, gap: space[8], flexShrink: 0 }}>
          {props.trailing}
        </View>
      </If>
    </View>
  );
}
