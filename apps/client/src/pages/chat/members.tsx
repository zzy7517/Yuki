import {
  type Layout,
  Button,
  colors,
  dialogWidth,
  focusRing,
  grow,
  Icon,
  Label,
  Modal,
  row,
  SmoothScroll,
  CheckControl,
  CloseButton,
  avatar,
  control,
  icon,
  opacity,
  radius,
  space,
  weight,
} from "../../ui";
import { RuntimeButton } from "../settings/agents/runtime";
import type {
  ConversationInfo,
  MachineView,
  MemberView,
  ProjectView,
  AgentView,
} from "@yuki/client-contracts";

import { signal, View, type JSX } from "nsh";

import { AgentFace } from "../../components/agent-face";

import { EmptyState } from "../../components/empty-state";
import { inSheet, MenuFrame, MenuRow, MenuRule } from "../../ui/menu-frame";
import { canHover, touchRow, touchScreen, touchSlop } from "../../ui/pointer";

import { showToast } from "../../components/toast";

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

export type AgentPicker =
  | { kind: "leader" }
  | { kind: "project" }
  | { kind: "task"; project: ProjectView | undefined; allowSwitch: boolean }
  | { kind: "chat" }
  | { kind: "temp"; machineId: string | undefined; allowSwitch: boolean };

function switchOperation(
  kind: AgentPicker["kind"],
): "switchProjectAgent" | "switchTaskAgent" | "switchGlobalLeader" | undefined {
  switch (kind) {
    case "task":
      return "switchTaskAgent";
    case "project":
      return "switchProjectAgent";
    case "leader":
      return "switchGlobalLeader";
  }
  return undefined;
}

export function StewardMenu(props: {
  conversationId: string;
  members: MemberView[];
  current?: string | null;
  appearance?: "seat" | "composer";
  phone?: boolean;
  picker: AgentPicker;
  disabled?: boolean;
  onSwitching?: (busy: boolean) => void;
  onChosen?: (agentId: string) => void;
  modelOverride?: string | undefined;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const pending = signal<string | null | undefined>();
  let turn = 0;
  const activeSteward = (): string | null | undefined =>
    pending() !== undefined ? pending() : (props.current ?? null);
  const taskProject = (): ProjectView | undefined =>
    props.picker.kind === "task" ? props.picker.project : undefined;
  const workspaceMachineId = (): string | undefined =>
    props.picker.kind === "temp" ? props.picker.machineId : undefined;
  const projectChat = (): boolean => props.picker.kind === "project";
  const choosesLeader = (): boolean => props.picker.kind === "leader";
  const project = (): ProjectView | undefined => {
    if (props.picker.kind === "task") {
      return props.picker.project;
    }
    const projectId =
      host.section<ConversationInfo>(
        `conversations.${props.conversationId}`,
        "info",
      )?.projectId ??
      host.conversations().find((chat) => chat.id === props.conversationId)
        ?.projectId;
    return projectId !== undefined && projectId !== ""
      ? host.projects().find((one) => one.id === projectId)
      : undefined;
  };
  const runtime = (): boolean =>
    host.can("agents.resolveRuntime") && props.appearance === "composer";
  function choose(agentId: string | null): void {
    if (props.disabled === true || agentId === activeSteward()) {
      return;
    }
    const previousAgentId = props.current;
    const switchOp = switchOperation(props.picker.kind);
    const canSwitch =
      previousAgentId !== undefined &&
      previousAgentId !== null &&
      agentId !== null;
    if (switchOp && !canSwitch) {
      return;
    }
    const current =
      host.section<ConversationInfo>(
        `conversations.${props.conversationId}`,
        "info",
      ) ?? host.conversation(props.conversationId);
    const currentTurn = ++turn;
    pending.set(agentId);
    props.onSwitching?.(true);
    const request =
      switchOp && canSwitch
        ? host.call("conversations", switchOp, {
            conversationId: props.conversationId,
            previousAgentId,
            agentId,
          })
        : host.optimistic(
            props.conversationId,
            current?.leaderId === undefined
              ? { stewardId: agentId }
              : { stewardId: agentId, leaderId: agentId },
            () =>
              host.call("conversations", "setSteward", {
                conversationId: props.conversationId,
                agentId,
              }),
          );
    void request
      .then(() => {
        if (turn !== currentTurn) {
          return;
        }
        if (agentId !== null && agentId !== "") {
          props.onChosen?.(agentId);
        }
        pending.set(undefined);
      })
      .catch((problem: unknown) => {
        if (turn !== currentTurn) {
          return;
        }
        pending.set(undefined);
        showToast({
          title: uiText("saveFailed"),
          body: problemText(problem, host.names),
          tone: "red",
          action: {
            label: uiText("retry"),
            onPress: () => {
              choose(agentId);
            },
          },
        });
      })
      .finally(() => {
        if (turn === currentTurn) {
          props.onSwitching?.(false);
        }
      });
  }
  // A chat of several picks a steward among the members it has, or none at all. A bot's one seat
  // can be handed to any agent this chat's machine allows, not only whoever sits in it now;
  // current members stay first, so the person already here is the first choice.
  const plural = (): boolean => !projectChat() && props.members.length > 1;
  const choices = (): string[] => {
    if (plural()) {
      return props.members.map((member) => member.agentId);
    }
    const conversation = host
      .conversations()
      .find((entry) => entry.id === props.conversationId);
    const candidateProject =
      taskProject() ??
      (conversation
        ? host.projects().find((entry) => entry.id === conversation.projectId)
        : undefined);
    const machineId =
      workspaceMachineId() ??
      (candidateProject && candidateProject.kind !== "agent_home"
        ? (candidateProject.machineId ?? undefined)
        : undefined);
    const seen = new Set<string>();
    const ids: string[] = [];
    const add = (id: string): void => {
      if (seen.has(id)) {
        return;
      }
      seen.add(id);
      ids.push(id);
    };
    for (const member of props.members) {
      if (host.deletedAgent(member.agentId) === undefined) add(member.agentId);
    }
    for (const agent of host.people()) {
      // In a general (`agent_home`) chat, switching steward migrates the conversation to the
      // incoming agent's own `agent_home`, so all available agents are eligible.
      if (!agentAllowedOnMachine(agent, machineId, host.primaryId())) {
        continue;
      }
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
  const tone = (): "ink" | "muted" => (hovered() || open() ? "ink" : "muted");
  const inComposer = (): boolean => props.appearance === "composer";
  const machines = (): MachineView[] => host.list<MachineView>("machines");
  const machine = (id: string): MachineView | undefined => {
    const machineId = host.agent(id)?.machineId;
    return machines().find((one) =>
      machineId !== undefined && machineId !== null && machineId !== ""
        ? one.id === machineId
        : one.kind === "primary",
    );
  };
  const offline = (id: string): boolean => {
    const target = machine(id);
    return inComposer() && target?.kind === "ssh" && target.status !== "online";
  };
  const location = (id: string): string => {
    const target = machine(id);
    const chosenRuntime = host.agent(id)?.runtime;
    if (taskProject() && chosenRuntime !== undefined) {
      return runtimeName(chosenRuntime);
    }
    if (!inComposer() || !target || machines().length < 2) {
      return "";
    }
    const name =
      target.kind === "primary" ? uiText("sshHostThisComputer") : target.name;
    return offline(id) ? `${name} · ${uiText("machineOffline")}` : name;
  };
  /** Who answers a chat of one, even before a steward is named: its only member. */
  const answering = (): string => activeSteward() ?? props.members[0]?.agentId;
  const answeringName = (): string =>
    host.agentDisplay(answering())?.name ?? uiText("agent");

  return (
    <If
      when={runtime()}
      else={
        <MenuFrame
          label={
            inSheet()
              ? uiText(
                  inComposer()
                    ? choosesLeader()
                      ? "switchLeaderAgent"
                      : "switchAgent"
                    : "steward2",
                )
              : undefined
          }
          scroll
          disabled={props.disabled}
          align="start"
          onOpenChange={open.set}
          popupStyle={{
            width: menuWidth,
            paddingVertical: space[4],
          }}
          trigger={
            inComposer() ? (
              <View
                testID="composer-agent-picker"
                accessibilityLabel={
                  inSheet()
                    ? undefined
                    : uiText(
                        choosesLeader() ? "switchLeaderAgent" : "switchAgent",
                      )
                }
                accessibilityState={{ disabled: props.disabled === true }}
                focusVisibleStyle={focusRing(c())}
                hoverStyle={
                  canHover ? { backgroundColor: c().selected } : undefined
                }
                style={{
                  ...row,
                  height: props.phone === true ? control.touch : control.md,
                  minWidth: props.phone === true ? control.touch : 0,
                  maxWidth: menuWidth,
                  flexShrink: 1,
                  paddingHorizontal: space[8],
                  gap: space[4],
                  borderRadius: radius.md,
                  backgroundColor: open() ? c().selected : undefined,
                  opacity: props.disabled === true ? opacity.disabled : 1,
                  cursor: props.disabled === true ? "default" : "pointer",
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
                accessibilityLabel={inSheet() ? undefined : uiText("steward2")}
                hitSlop={touchSlop(control.sm)}
                onMouseEnter={() => {
                  hovered.set(canHover);
                }}
                onMouseLeave={() => {
                  hovered.set(false);
                }}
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
                  {host.agentDisplay(activeSteward())?.name ??
                    uiText("steward2")}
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
                onSelect={() => {
                  choose(id());
                }}
              >
                <AgentFace id={id()} size={avatar.sm} />
                <Label
                  variant="caption"
                  lines={1}
                  style={{ flex: 1, minWidth: 0 }}
                >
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
              checked={(activeSteward() ?? "") === ""}
              label={uiText("noSteward")}
              style={itemStyle()}
              onSelect={() => {
                choose(null);
              }}
            >
              <Label variant="caption" style={{ flex: 1 }}>
                {uiText("noSteward")}
              </Label>
              <If when={(activeSteward() ?? "") === ""}>
                <Icon name="check" size={icon.sm} />
              </If>
            </MenuRow>
          </If>
        </MenuFrame>
      }
    >
      <RuntimeButton
        purpose="switch"
        leader={choosesLeader()}
        markRuntime
        modelOverride={props.modelOverride}
        phone={props.phone}
        current={answering()}
        disabled={props.disabled}
        machineId={
          workspaceMachineId() ??
          taskProject()?.machineId ??
          (projectChat() ? (project()?.machineId ?? undefined) : undefined)
        }
        onSelect={choose}
      />
    </If>
  );
}

const inviteListMaxHeight = 224;

const title = (): string => uiText("inviteAgents");

export function InviteAgents(props: {
  conversationId: string;
  members: MemberView[];
  layout: Layout;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const phone = (): boolean => props.layout === "phone";
  const selected = signal<string[]>([]);
  const saving = signal(false);
  const agentsLoad = useLoadState({ targets: () => ["agents"] });
  const projectMachineId = (): string | undefined => {
    const conversation = host
      .conversations()
      .find((entry) => entry.id === props.conversationId);
    const project = conversation
      ? host.projects().find((entry) => entry.id === conversation.projectId)
      : undefined;
    return project && project.kind !== "agent_home"
      ? (project.machineId ?? undefined)
      : undefined;
  };
  const machines = (): MachineView[] => host.list<MachineView>("machines");
  const candidates = (): AgentView[] =>
    host
      .people()
      .filter(
        (agent) => !props.members.some((member) => member.agentId === agent.id),
      );
  const inviteIds = (): string[] => {
    const machineId = projectMachineId();
    return selected().filter((id) => {
      const found = candidates().find((agent) => agent.id === id);
      return (
        found !== undefined &&
        agentAllowedOnMachine(found, machineId, host.primaryId())
      );
    });
  };
  async function invite(): Promise<void> {
    const agentIds = inviteIds();
    if (saving() || agentIds.length === 0) {
      return;
    }
    saving.set(true);
    const result = await host.action(() =>
      host.call("conversations", "invite", {
        conversationId: props.conversationId,
        agentIds,
      }),
    );
    saving.set(false);
    if (result) {
      props.onClose();
    }
  }
  const content = (): JSX.Element => (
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
          style={phone() ? grow : { maxHeight: inviteListMaxHeight }}
          scrollbar={false}
        >
          <Each of={candidates()} key={(agent) => agent.id}>
            {(agent, index) => {
              const note = (): string | undefined =>
                onlyOnMachineNote(agent(), projectMachineId(), machines());
              const disabled = (): boolean => note() !== undefined;
              return (
                <CheckControl
                  size={icon.md}
                  checked={!disabled() && selected().includes(agent().id)}
                  disabled={disabled()}
                  label={agent().name}
                  onChange={(checked) => {
                    if (disabled()) {
                      return;
                    }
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
          tone="ghost"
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
  );
}
