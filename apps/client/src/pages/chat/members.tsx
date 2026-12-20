import { RuntimeButton } from "../settings/agents/runtime";
import type {
  MachineView,
  MemberView,
  ProjectView,
} from "@eta/client-contracts";
import type { Layout } from "../../components";
import { signal, View, windowSize } from "nsh";
import {
  Button,
  colors,
  dialogWidth,
  fill,
  focusRing,
  grow,
  Icon,
  Label,
  Modal,
  NativeDialog,
  row,
  SmoothScroll,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { CheckControl } from "../../components/check-control";
import { EmptyState } from "../../components/empty-state";
import {
  canHover,
  inSheet,
  MenuFrame,
  MenuRow,
  MenuRule,
  touchRow,
  touchScreen,
  touchSlop,
} from "../../components/menu";
import { CloseButton } from "../../components/navigation-buttons";
import { showToast } from "../../components/toast";
import {
  avatar,
  control,
  icon,
  opacity,
  radius,
  shadow,
  space,
  weight,
} from "../../components/tokens";
import { formatLocale, uiText } from "../../i18n";
import {
  agentAllowedOnMachine,
  onlyOnMachineNote,
} from "../../services/agent-machine";
import { runtimeName } from "../../services/machine-refusal";
import { problemText } from "../../services/problem-text";
import { useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";

/** The steward menu's rows: a sheet's on phones, a list row elsewhere (a touch screen's are
 * `touchRow`). */
const menuRowHeight = { sheet: 52, desktop: 32 } as const;
/** A face, a name, and the check: wider than an action menu so the name is readable. */
const menuWidth = 240;

/** Invite agents: its title bar off phones, an agent's row, the phone sheet and its footer. */
const inviteHeaderHeight = 40;
const agentRowHeight = { phone: 52, desktop: 32 } as const;
const phoneSheetHeight = 380;
const phoneFooterHeight = 56;

export function StewardMenu(props: {
  conversationId: string;
  members: MemberView[];
  current?: string | null;
  appearance?: "seat" | "composer";
  phone?: boolean;
  leader?: boolean;
  projectChat?: boolean;
  taskProject?: ProjectView | undefined;
  pendingProject?: ProjectView | undefined;
  disabled?: boolean;
  onSwitching?: (busy: boolean) => void;
  onChosen?: (agentId: string) => void;
  modelOverride?: string | undefined;
  onPendingModel?: ((model: string | null) => void) | undefined;
}) {
  const host = useHost();
  const c = colors();
  const pending = signal<string | null | undefined>(undefined);
  let turn = 0;
  const activeSteward = () =>
    pending() !== undefined ? pending() : (props.current ?? null);
  const project = () =>
    props.pendingProject ??
    props.taskProject ??
    host
      .projects()
      .find(
        (one) =>
          one.id ===
          host.conversations().find((chat) => chat.id === props.conversationId)
            ?.projectId,
      );
  const main = () =>
    !props.taskProject &&
    (props.pendingProject ||
      (props.projectChat &&
        project()?.mainConversationId === props.conversationId))
      ? project()
      : undefined;
  const runtime = () =>
    host.can("agents.resolveRuntime") && props.appearance === "composer";
  function choose(agentId: string | null, replyOnly = false) {
    if (props.disabled) return;
    const target =
      runtime() && !replyOnly && host.can("projects.setRuntime")
        ? main()
        : undefined;
    if (
      target
        ? agentId === target.leaderAgentId && !target.followsHome
        : agentId === activeSteward()
    )
      return;
    if (props.pendingProject && !target) {
      if (agentId) props.onChosen?.(agentId);
      return;
    }
    const previousAgentId = props.current;
    const switchOp = props.taskProject
      ? "switchTaskAgent"
      : props.projectChat
        ? "switchProjectAgent"
        : props.leader
          ? "switchGlobalLeader"
          : undefined;
    if (!target && switchOp && (previousAgentId == null || agentId == null))
      return;
    const currentTurn = ++turn;
    pending.set(agentId);
    props.onSwitching?.(true);
    const request = target
      ? host.call("projects", "setRuntime", {
          projectId: target.id,
          previousAgentId: target.leaderAgentId ?? null,
          agentId,
        })
      : switchOp && previousAgentId != null && agentId != null
        ? host.call("conversations", switchOp, {
            conversationId: props.conversationId,
            previousAgentId,
            agentId,
          })
        : host.optimistic(props.conversationId, { stewardId: agentId }, () =>
            host.call("conversations", "setSteward", {
              conversationId: props.conversationId,
              agentId,
            }),
          );
    void request
      .then(() => {
        if (turn !== currentTurn) return;
        if (target && props.pendingProject) props.onChosen?.("");
        else if (agentId) props.onChosen?.(agentId);
        if (target || switchOp) pending.set(undefined);
        else
          setTimeout(() => {
            if (turn === currentTurn) pending.set(undefined);
          }, 1500);
      })
      .catch((problem: unknown) => {
        if (turn !== currentTurn) return;
        pending.set(undefined);
        showToast({
          title: uiText("saveFailed"),
          body: problemText(problem, host.names),
          tone: "red",
          action: {
            label: uiText("retry"),
            onPress: () => choose(agentId, replyOnly),
          },
        });
      })
      .finally(() => {
        if (turn === currentTurn) props.onSwitching?.(false);
      });
  }
  // A chat of several picks a steward among the members it has, or none at all. A bot's one seat
  // can be handed to any agent this chat's machine allows, not only whoever sits in it now;
  // current members stay first, so the person already here is the first choice.
  const plural = () => !props.projectChat && props.members.length > 1;
  const choices = () => {
    if (plural()) return props.members.map((member) => member.agentId);
    const conversation = host
      .conversations()
      .find((entry) => entry.id === props.conversationId);
    const project =
      props.taskProject ??
      props.pendingProject ??
      (conversation
        ? host.projects().find((entry) => entry.id === conversation.projectId)
        : undefined);
    const machineId =
      project && project.kind !== "agent_home" ? project.machineId : undefined;
    const seen = new Set<string>();
    const ids: string[] = [];
    const add = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      ids.push(id);
    };
    // A cross-machine home Leader can always be reselected before sending.
    if (props.pendingProject?.leaderAgentId)
      add(props.pendingProject.leaderAgentId);
    for (const member of props.members) add(member.agentId);
    for (const agent of host.people()) {
      // In a general (`agent_home`) chat, switching steward migrates the conversation to the
      // incoming agent's own `agent_home`, so all available agents are eligible.
      if (!agentAllowedOnMachine(agent, machineId, host.primaryId())) continue;
      add(agent.id);
    }
    return ids;
  };
  const itemStyle = () => ({
    ...row,
    gap: space[8],
    paddingHorizontal: inSheet() ? space[16] : space[12],
    height: inSheet()
      ? menuRowHeight.sheet
      : touchScreen
        ? touchRow
        : menuRowHeight.desktop,
  });
  const hovered = signal(false);
  const open = signal(false);
  const tone = () => (hovered() || open() ? "ink" : "muted");
  const inComposer = () => props.appearance === "composer";
  const machines = () => host.list<MachineView>("machines");
  const machine = (id: string) => {
    const machineId = host.agent(id)?.machineId;
    return machines().find((one) =>
      machineId ? one.id === machineId : one.kind === "primary",
    );
  };
  const offline = (id: string) => {
    const target = machine(id);
    return inComposer() && target?.kind === "ssh" && target.status !== "online";
  };
  const location = (id: string) => {
    const target = machine(id);
    const runtime = host.agent(id)?.runtime;
    if (props.taskProject && runtime) return runtimeName(runtime);
    if (!inComposer() || !target || machines().length < 2) return "";
    const name =
      target.kind === "primary" ? uiText("sshHostThisComputer") : target.name;
    return offline(id) ? name + " · " + uiText("machineOffline") : name;
  };
  /** Who answers a chat of one, even before a steward is named: its only member. */
  const answering = () => activeSteward() ?? props.members[0]?.agentId;
  const answeringName = () => host.agent(answering())?.name ?? uiText("agent");

  async function setModel(model: string | null) {
    const agentId = props.current;
    if (!agentId || props.disabled) return;
    if (props.pendingProject) return props.onPendingModel?.(model);
    props.onSwitching?.(true);
    try {
      await host.action(async () =>
        props.taskProject
          ? host.call("conversations", "switchTaskAgent", {
              conversationId: props.conversationId,
              previousAgentId: agentId,
              agentId,
              modelOverride: model,
            })
          : host.call("conversations", "setModelOverride", {
              conversationId: props.conversationId,
              agentId,
              model,
            }),
      );
    } finally {
      props.onSwitching?.(false);
    }
  }
  const projectLeader = () => !!main() && host.can("projects.setRuntime");
  if (runtime())
    return (
      <RuntimeButton
        purpose={
          props.taskProject
            ? "worker"
            : props.leader
              ? "leader"
              : projectLeader()
                ? "project"
                : "reply"
        }
        projectLeaderId={main()?.leaderAgentId}
        modelOverride={props.modelOverride}
        onModel={
          props.taskProject || props.leader || props.projectChat
            ? setModel
            : undefined
        }
        onReply={
          projectLeader() && host.can("conversations.switchProjectAgent")
            ? (id) => choose(id, true)
            : undefined
        }
        phone={props.phone}
        current={answering()}
        disabled={props.disabled}
        machineId={
          props.taskProject?.machineId ??
          (props.projectChat || props.pendingProject
            ? project()?.machineId
            : undefined)
        }
        onSelect={choose}
        onFollow={
          projectLeader() && main()?.followsHome === false
            ? () => choose(null)
            : undefined
        }
      />
    );
  return (
    <MenuFrame
      scroll
      disabled={props.disabled}
      align="start"
      onOpenChange={open.set}
      popupStyle={{
        width: menuWidth,
        borderWidth: 1,
        borderColor: c().strong,
        backgroundColor: c().canvas,
      }}
      trigger={
        inComposer() ? (
          <View
            testID="composer-agent-picker"
            accessibilityLabel={uiText(
              props.leader ? "switchLeaderAgent" : "switchAgent",
            )}
            accessibilityState={{ disabled: !!props.disabled }}
            focusVisibleStyle={focusRing(c())}
            hoverStyle={
              canHover ? { backgroundColor: c().selected } : undefined
            }
            style={{
              ...row,
              height: props.phone ? control.touch : control.md,
              minWidth: props.phone ? control.touch : 0,
              maxWidth: menuWidth,
              flexShrink: 1,
              paddingHorizontal: space[8],
              gap: space[4],
              borderRadius: radius.md,
              backgroundColor: open() ? c().selected : undefined,
              opacity: props.disabled ? opacity.disabled : 1,
              cursor: props.disabled ? "default" : "pointer",
            }}
          >
            <AgentFace id={answering()} size={avatar.sm} />
            <Label
              variant="small"
              lines={1}
              style={{ flexShrink: 1, minWidth: 0 }}
            >
              {answeringName()}
            </Label>
            <Icon name="down" size={icon.sm} tone="muted" />
          </View>
        ) : (
          <View
            accessibilityLabel={uiText("steward2")}
            hitSlop={touchSlop(control.sm)}
            onMouseEnter={() => hovered.set(canHover)}
            onMouseLeave={() => hovered.set(false)}
            hoverStyle={canHover ? { borderColor: c().strong } : undefined}
            expandedStyle={{ borderColor: c().strong }}
            focusVisibleStyle={focusRing(c())}
            style={{
              ...row,
              height: control.sm,
              gap: space[4],
              paddingHorizontal: space[8],
              borderWidth: 1,
              borderRadius: radius.md,
              borderColor: open() ? c().strong : c().border,
              flexShrink: 1,
              minWidth: 0,
              cursor: "pointer",
            }}
          >
            <If when={activeSteward()}>
              <AgentFace id={activeSteward()} size={avatar.sm} />
            </If>
            <Label
              variant="small"
              tone={tone()}
              lines={1}
              style={{ flexShrink: 1 }}
            >
              {host.agent(activeSteward())?.name ?? uiText("steward2")}
            </Label>
            <Icon name="down" size={icon.sm} tone={tone()} />
          </View>
        )
      }
    >
      <Each of={choices()} key={(id) => id}>
        {(id) => (
          <MenuRow
            role="menuitemradio"
            checked={id() === activeSteward()}
            description={location(id())}
            disabled={offline(id()) || props.disabled}
            label={host.agent(id())?.name ?? uiText("agent")}
            style={itemStyle()}
            onSelect={() => choose(id())}
          >
            <AgentFace id={id()} size={avatar.sm} />
            <Label variant="caption" lines={1} style={{ flex: 1, minWidth: 0 }}>
              {host.agent(id())?.name ?? uiText("agent")}
            </Label>
            <If when={location(id())}>
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ flexShrink: 1 }}
              >
                {location(id())}
              </Label>
            </If>
            <If when={id() === activeSteward()}>
              <Icon name="check" size={icon.sm} />
            </If>
          </MenuRow>
        )}
      </Each>
      {/* A bot has one agent, and clearing its seat would leave nobody to answer. */}
      <If when={plural()}>
        <MenuRule style={{ height: 1, backgroundColor: c().border }} />
        <MenuRow
          role="menuitemradio"
          checked={!activeSteward()}
          label={uiText("noSteward")}
          style={itemStyle()}
          onSelect={() => choose(null)}
        >
          <Label variant="caption" style={{ flex: 1 }}>
            {uiText("noSteward")}
          </Label>
          <If when={!activeSteward()}>
            <Icon name="check" size={icon.sm} />
          </If>
        </MenuRow>
      </If>
    </MenuFrame>
  );
}

export function InviteAgents(props: {
  conversationId: string;
  members: MemberView[];
  layout: Layout;
  onClose: () => void;
}) {
  const host = useHost();
  const c = colors();
  const phone = () => props.layout === "phone";
  const title = () => uiText("inviteAgents");
  const selected = signal<string[]>([]);
  const saving = signal(false);
  const agentsLoad = useLoadState({ targets: () => ["agents"] });
  const projectMachineId = () => {
    const conversation = host
      .conversations()
      .find((entry) => entry.id === props.conversationId);
    const project = conversation
      ? host.projects().find((entry) => entry.id === conversation.projectId)
      : undefined;
    return project && project.kind !== "agent_home"
      ? project.machineId
      : undefined;
  };
  const machines = () => host.list<MachineView>("machines");
  const candidates = () =>
    host
      .people()
      .filter(
        (agent) => !props.members.some((member) => member.agentId === agent.id),
      );
  const inviteIds = () => {
    const machineId = projectMachineId();
    return selected().filter((id) => {
      const found = candidates().find((agent) => agent.id === id);
      return (
        found !== undefined &&
        agentAllowedOnMachine(found, machineId, host.primaryId())
      );
    });
  };
  async function invite() {
    const agentIds = inviteIds();
    if (saving() || !agentIds.length) return;
    saving.set(true);
    const result = await host.action(() =>
      host.call("conversations", "invite", {
        conversationId: props.conversationId,
        agentIds,
      }),
    );
    saving.set(false);
    if (result) props.onClose();
  }
  const placement = () => ({
    left: Math.max(
      16,
      Math.min(windowSize().width / 2 + 16, windowSize().width - 400),
    ),
    top: Math.max(
      16,
      Math.min(windowSize().height / 2 - 32, windowSize().height - 264),
    ),
  });
  const content = () => (
    <>
      <If when={!phone()}>
        <View
          style={{
            ...row,
            justifyContent: "space-between",
            minHeight: inviteHeaderHeight,
            paddingHorizontal: space[16],
          }}
        >
          <Label weight={weight.regular}>{title()}</Label>
          <CloseButton
            size={control.sm}
            iconSize={icon.sm}
            disabled={saving()}
            onPress={props.onClose}
            style={{ marginRight: -space[2] }}
          />
        </View>
      </If>
      <View
        style={{
          paddingHorizontal: space[16],
          paddingTop: phone() ? space[16] : space[2],
          gap: space[12],
          ...(phone() ? grow : {}),
        }}
      >
        <Label tone="muted" variant="caption">
          {uiText("membersCanReadTheGroupChat")}
        </Label>
        <SmoothScroll
          style={
            phone()
              ? grow
              : {
                  maxHeight: Math.max(
                    64,
                    Math.min(225, windowSize().height - placement().top - 148),
                  ),
                }
          }
          scrollbar={false}
        >
          <Each of={candidates()} key={(agent) => agent.id}>
            {(agent, index) => {
              const note = () =>
                onlyOnMachineNote(agent(), projectMachineId(), machines());
              const disabled = () => note() !== undefined;
              return (
                <CheckControl
                  size={icon.md}
                  checked={!disabled() && selected().includes(agent().id)}
                  disabled={disabled()}
                  label={agent().name}
                  onChange={(checked) => {
                    if (disabled()) return;
                    selected.update((ids) =>
                      checked
                        ? [...ids, agent().id]
                        : ids.filter((id) => id !== agent().id),
                    );
                  }}
                  style={{
                    ...row,
                    gap: phone() ? space[12] : space[8],
                    paddingHorizontal: phone() ? space[4] : 0,
                    minHeight: phone()
                      ? agentRowHeight.phone
                      : agentRowHeight.desktop,
                    borderTopWidth: phone() && index() === 0 ? 1 : 0,
                    borderBottomWidth: phone() ? 1 : 0,
                    borderColor: c().border,
                    cursor: disabled() ? "default" : "pointer",
                    ...(disabled() ? { opacity: opacity.disabled } : {}),
                  }}
                >
                  <AgentFace
                    id={agent().id}
                    size={phone() ? avatar.md : avatar.sm}
                  />
                  <Label style={{ flex: phone() ? 1 : undefined }}>
                    {agent().name}
                  </Label>
                  <Label variant="caption" tone="muted">
                    {note() ?? runtimeName(agent().runtime || "")}
                  </Label>
                </CheckControl>
              );
            }}
          </Each>
          <If when={!candidates().length}>
            <EmptyState
              size="row"
              status={agentsLoad.shown()}
              loading={uiText("loadingAgents")}
              error={{
                title: uiText("agentsDidNotLoad"),
                retry: agentsLoad.retry,
                retrying: agentsLoad.retrying(),
              }}
              empty={{
                title: host.people().length
                  ? uiText("allAgentsAreAlreadyMembers")
                  : uiText("settingsNoAgents"),
              }}
              style={{ paddingHorizontal: 0 }}
            />
          </If>
        </SmoothScroll>
      </View>
      <View
        style={{
          ...row,
          justifyContent: "flex-end",
          ...(phone()
            ? { height: phoneFooterHeight, paddingHorizontal: space[16] }
            : { padding: space[16] }),
          gap: space[8],
          marginTop: phone() ? 0 : space[4],
          borderTopWidth: phone() ? 1 : 0,
          borderColor: c().border,
        }}
      >
        <If when={!phone() && candidates().length && !inviteIds().length}>
          <Label variant="caption" tone="muted" style={{ flex: 1 }}>
            {formatLocale().startsWith("zh")
              ? "勾选要邀请的智能体"
              : "Tick the agents to invite"}
          </Label>
        </If>
        <Button
          label={uiText("cancel")}
          exit
          size={phone() ? control.sm : control.md}
          tone={phone() ? "ghost" : "plain"}
          disabled={saving()}
          onPress={props.onClose}
        />
        <Button
          label={uiText("invite", { length: inviteIds().length })}
          tone="primary"
          size={phone() ? control.sm : control.md}
          disabled={!inviteIds().length}
          busy={saving()}
          onPress={() => void invite()}
        />
      </View>
    </>
  );
  return (
    <If
      when={props.layout === "tablet"}
      else={
        <Modal
          title={title()}
          width={dialogWidth.md}
          height={phone() ? phoneSheetHeight : undefined}
          phone={phone()}
          sheet={phone()}
          hideHeader={!phone()}
          overPhoneNavigation
          dismissible={!saving()}
          onClose={props.onClose}
        >
          {content()}
        </Modal>
      }
    >
      <NativeDialog
        accessibilityLabel={title()}
        animation="none"
        style={fill}
        backdropStyle={{ backgroundColor: c().sheetScrim }}
        closeOnEscape={!saving()}
        closeOnBackdropPress={!saving()}
        onOpenChange={({ open }) => {
          if (!open && !saving()) props.onClose();
        }}
      >
        <View
          role="dialog"
          accessibilityLabel={title()}
          style={{
            position: "absolute",
            ...placement(),
            width: dialogWidth.md,
            maxWidth: "100%",
            borderWidth: 1,
            borderColor: c().strong,
            backgroundColor: c().canvas,
            boxShadow: shadow().popover,
          }}
        >
          {content()}
        </View>
      </NativeDialog>
    </If>
  );
}
