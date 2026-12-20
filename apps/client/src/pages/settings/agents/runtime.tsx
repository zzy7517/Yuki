import {
  AGENT_RUNTIMES,
  type AgentView,
  type MachineView,
  type ProjectView,
} from "@eta/client-contracts";
import {
  Button,
  colors,
  dialogWidth,
  focusRing,
  Icon,
  Label,
  Modal,
  row,
  SmoothScroll,
} from "../../../components";
import { AgentFace } from "../../../components/agent-face";
import {
  RuntimeMark,
  runtimeHasMark,
  shownRuntimeModel,
} from "../../../components/runtime-mark";
import { SearchField } from "../../../ui";
import { createRovingFocus } from "../../../ui/behaviors";
import { agentAllowedOnMachine } from "../../../services/agent-machine";
import { signal, View } from "nsh";
import {
  avatar,
  control,
  icon,
  radius,
  space,
} from "../../../components/tokens";
import { localizedText, uiText, useText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { runtimeName } from "../../../services/machine-refusal";
import { Badge } from "../../../ui/badge";
import { AgentEditor } from "./editor";

const choiceHeight = 224;
interface PickerProps {
  /** Omit the purpose for an existing runtime configuration. */
  purpose?: "leader" | "project" | "worker" | "chat" | undefined;
  modelOverride?: string | undefined;
  current?: string | null | undefined;
  machineId?: string | undefined;
  phone?: boolean | undefined;
  disabled?: boolean | undefined;
  memory?: boolean;
  /** Composer trigger: the runtime name becomes its brand mark. */
  markRuntime?: boolean;
  /**
   * The project's Leader where this chat is the project's main chat and another executor answers
   * it. The trigger then marks the executor as this chat's own pick, and the picker says who
   * answers the chat and who the Leader is.
   */
  projectLeader?: string | undefined;
  /** No mark beside the control, which would not fit beside its model: the composer says it. */
  unmarked?: boolean | undefined;
  onSelect: (id: string) => void;
  onFollow?: (() => void) | undefined;
}

function pickerTitle(purpose: PickerProps["purpose"]) {
  switch (purpose) {
    case "leader":
      return uiText("switchLeaderAgent");
    case "project":
      return localizedText("Change project Leader", "更换项目 Leader");
    case "worker":
      return localizedText("Choose Worker", "指定 Worker");
    case "chat":
      return localizedText("New chat", "新建聊天");
    default:
      return localizedText("Choose runtime", "选择运行配置");
  }
}

function runtimeDetails(
  agent: AgentView,
  host: ReturnType<typeof useHost>,
  model = agent.model,
) {
  const machine = agent.machineId ?? host.primaryId();
  return [
    runtimeName(agent.runtime),
    shownRuntimeModel(model),
    agent.thinkingLevel,
    machine ? host.names.machine?.(machine) : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** An agent as the picker names it when it says who is who: its name too unless it is a runtime. */
function agentTitle(
  agent: AgentView,
  host: ReturnType<typeof useHost>,
): string {
  return [
    agent.runtimeOnly ? undefined : agent.name,
    runtimeDetails(agent, host),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Another executor than the project's Leader answers a project's main chat, made or not yet: both
 * are known here, and are not one. The composer then says of the chat what it shows, as the
 * project's row says of the Leader something else; with the Leader answering, or anywhere but a
 * main chat, there is nothing to tell apart.
 */
export function apartFromLeader(
  host: ReturnType<typeof useHost>,
  executor: string | null | undefined,
  projectLeader: string | undefined,
): boolean {
  return (
    !!projectLeader &&
    !!executor &&
    projectLeader !== executor &&
    !!host.agent(projectLeader) &&
    !!host.agent(executor)
  );
}

/** The mark beside the composer's control while `apartFromLeader` says there is something to tell apart. */
export function ChatOwnPick() {
  return <Badge icon="info" label={uiText("chatOwnPick")} />;
}

/** Who answers this chat and who the project's Leader is, each with what it runs. */
function ExecutorNote(props: { of: string; leader: string }) {
  const host = useHost();
  const line = (agentId: string, role: string, testID: string) => {
    const agent = () => host.agent(agentId);
    return (
      <If when={agent()}>
        {(one) => (
          <View
            testID={testID}
            style={{ ...row, gap: space[8], minWidth: 0, flexShrink: 1 }}
          >
            <AgentFace id={agentId} size={avatar.sm} />
            <Label variant="small" tone="muted" style={{ flexShrink: 0 }}>
              {role}
            </Label>
            <Label
              variant="small"
              lines={1}
              style={{ flexShrink: 1, minWidth: 0 }}
            >
              {agentTitle(one(), host)}
            </Label>
          </View>
        )}
      </If>
    );
  };
  return (
    <View
      testID="executor-note"
      style={{ gap: space[4], minWidth: 0, flexShrink: 1 }}
    >
      {line(props.of, uiText("chatExecutor"), "executor-note-chat")}
      {line(props.leader, uiText("projectLeaderLabel"), "executor-note-leader")}
      <Label variant="caption" tone="muted">
        {uiText("chatOwnPickScope")}
      </Label>
    </View>
  );
}

export function RuntimeButton(props: PickerProps) {
  const host = useHost();
  const c = colors();
  const open = signal(false);
  const current = () => host.agent(props.current);
  const marked = () => {
    const agent = current();
    return !!props.markRuntime && !!agent && runtimeHasMark(agent.runtime);
  };
  const apart = () => apartFromLeader(host, props.current, props.projectLeader);
  /** The mark beside the control: there is something to tell apart, and room to say it there. */
  const badged = () => apart() && !props.unmarked;
  const spoken = () => {
    const base = label();
    const leader = host.agent(props.projectLeader);
    return apart() && leader
      ? base +
          ". " +
          uiText("chatOwnPickSpoken", { leader: agentTitle(leader, host) })
      : base;
  };
  const label = () => {
    const agent = current();
    if (!agent) return pickerTitle(props.purpose);
    return [
      props.purpose && !agent.runtimeOnly ? agent.name : undefined,
      runtimeDetails(agent, host, props.modelOverride ?? agent.model),
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const visible = () => {
    const agent = current();
    if (!agent || !props.markRuntime) return label();
    const machine = agent.machineId ?? host.primaryId();
    return [
      props.purpose && !agent.runtimeOnly ? agent.name : undefined,
      marked() ? undefined : runtimeName(agent.runtime),
      shownRuntimeModel(props.modelOverride ?? agent.model),
      agent.thinkingLevel,
      machine ? host.names.machine?.(machine) : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  return (
    <View
      style={{
        // Should the two not fit after all (a long model), the control's own text gives way as it
        // does without the mark: the mark never runs over what follows it.
        ...(badged() ? { ...row, alignItems: "center", gap: space[4] } : {}),
        minWidth: 0,
        flexShrink: 1,
      }}
    >
      <View
        testID="runtime-picker"
        role="button"
        accessibilityLabel={spoken()}
        accessibilityState={{ disabled: !!props.disabled }}
        onPress={() => {
          if (props.disabled) return;
          open.set(true);
        }}
        hoverStyle={{ backgroundColor: c().selected }}
        focusVisibleStyle={focusRing(c())}
        style={{
          ...row,
          minWidth: 0,
          ...(badged() ? { flexShrink: 1 } : {}),
          gap: space[4],
          paddingHorizontal: space[8],
          height: props.phone ? control.touch : control.md,
          borderRadius: radius.md,
          cursor: "pointer",
        }}
      >
        <If when={marked() ? current() : undefined}>
          {(agent) => (
            <RuntimeMark
              runtime={agent().runtime}
              size={avatar.sm}
              testID="runtime-picker-mark"
            />
          )}
        </If>
        <If when={visible()}>
          <Label
            lines={1}
            variant="small"
            tone={props.disabled ? "muted" : "mutedInk"}
            style={{ flexShrink: 1 }}
          >
            {visible()}
          </Label>
        </If>
        <Icon name="down" size={icon.sm} tone="muted" />
      </View>
      <If when={badged()}>
        <ChatOwnPick />
      </If>
      <If when={open()}>
        <RuntimePicker {...props} onClose={() => open.set(false)} />
      </If>
    </View>
  );
}

export function RuntimePicker(props: PickerProps & { onClose: () => void }) {
  const host = useHost();
  const c = colors();
  const text = useText();
  // Earlier hosts only accept runtime bindings for projects.setRuntime.
  const supportsNamed =
    !!props.purpose &&
    (props.purpose !== "project" || host.can("conversations.setModelOverride"));
  const page = signal<"choose" | "runtime" | "named">(
    supportsNamed ? "choose" : "runtime",
  );
  const query = signal("");
  const select = (id: string) => {
    if (!props.disabled) props.onSelect(id);
    props.onClose();
  };
  const initial = () => {
    const agent = host.agent(props.current);
    return props.machineId &&
      props.machineId !== (agent?.machineId ?? host.primaryId())
      ? undefined
      : agent;
  };
  const search = () => query().trim().toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(search());
  const offline = (agent: AgentView) =>
    host
      .list<MachineView>("machines")
      .some(
        (m) =>
          m.id === agent.machineId && m.kind === "ssh" && m.status !== "online",
      );
  const custom = () =>
    host
      .people()
      .filter(
        (agent) =>
          !agent.runtimeOnly &&
          agentAllowedOnMachine(agent, props.machineId, host.primaryId()) &&
          matches(agent.name + " " + runtimeDetails(agent, host)),
      );
  const roving = createRovingFocus({
    orientation: "vertical",
    items: () =>
      custom().map((one) => ({ id: one.id, disabled: offline(one) })),
  });
  const runtimeMatch = () =>
    search()
      ? AGENT_RUNTIMES.find((id) => matches(runtimeName(id)))
      : undefined;
  // Said in either page while another executor than the project's Leader answers this chat.
  const said = () => apartFromLeader(host, props.current, props.projectLeader);
  const note = () => (
    <ExecutorNote of={props.current!} leader={props.projectLeader!} />
  );
  return (
    <>
      <If when={page() === "choose"}>
        <Modal
          title={pickerTitle(props.purpose)}
          width={dialogWidth.md}
          phone={props.phone}
          overPhoneNavigation
          modalFocus
          onClose={props.onClose}
        >
          <View style={{ padding: space[12], gap: space[8], flexShrink: 1 }}>
            <If when={said()}>{note()}</If>
            <SearchField
              autoFocus={!props.phone}
              label={localizedText(
                "Search agents and runtimes",
                "搜索智能体和运行方式",
              )}
              value={query()}
              onChange={query.set}
            />
            <View style={{ ...row, justifyContent: "space-between" }}>
              <Label variant="small" tone="muted">
                {text("customAgents")}
              </Label>
              <If when={host.can("agents.create")}>
                <Button
                  size={props.phone ? control.touch : undefined}
                  tone="ghost"
                  icon="plus"
                  label={uiText("newAgent")}
                  onPress={() => page.set("named")}
                />
              </If>
            </View>
            <SmoothScroll
              style={{ flexShrink: 1, maxHeight: choiceHeight }}
              scrollbar={false}
            >
              <View
                captureKeys={roving.captureKeys}
                onKeyDown={roving.onKeyDown}
              >
                <Each of={custom()} key={(item) => item.id}>
                  {(item) => (
                    <View
                      role="radio"
                      accessibilityLabel={item().name}
                      accessibilityState={{
                        checked: item().id === props.current,
                        disabled: offline(item()),
                      }}
                      ref={(node) => roving.register(item().id, node)}
                      focusable={roving.isTabStop(item().id)}
                      onPress={() => {
                        if (!offline(item())) select(item().id);
                      }}
                      hoverStyle={{ backgroundColor: c().selectedSoft }}
                      focusVisibleStyle={focusRing(c(), "inset")}
                      style={{
                        ...row,
                        minHeight: control.touch,
                        paddingHorizontal: space[8],
                        gap: space[8],
                        cursor: offline(item()) ? "default" : "pointer",
                        borderRadius: radius.md,
                      }}
                    >
                      <AgentFace id={item().id} />
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Label
                          lines={1}
                          tone={offline(item()) ? "muted" : "ink"}
                        >
                          {item().name}
                        </Label>
                        <Label lines={1} tone="muted" variant="caption">
                          {[
                            offline(item())
                              ? uiText("machineOffline")
                              : undefined,
                            runtimeDetails(item(), host),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </Label>
                      </View>
                      <If when={item().id === props.current}>
                        <Icon name="check" size={icon.sm} />
                      </If>
                    </View>
                  )}
                </Each>
                <If when={!custom().length}>
                  <Label tone="muted" variant="small">
                    {search()
                      ? localizedText("No matching agents", "没有匹配的智能体")
                      : uiText("settingsNoAgents")}
                  </Label>
                </If>
              </View>
            </SmoothScroll>
            <Label variant="small" tone="muted">
              {text("runtimes")}
            </Label>
            <Button
              size={props.phone ? control.touch : undefined}
              label={
                runtimeMatch()
                  ? runtimeName(runtimeMatch() ?? "")
                  : localizedText(
                      "Choose runtime and model",
                      "选择运行时和模型",
                    )
              }
              icon="cpu"
              onPress={() => page.set("runtime")}
            />
            <If when={props.onFollow}>
              <Button
                size={props.phone ? control.touch : undefined}
                tone="ghost"
                label={localizedText("Follow Leader", "跟随 Leader")}
                onPress={() => {
                  props.onFollow?.();
                  props.onClose();
                }}
              />
            </If>
          </View>
        </Modal>
      </If>
      <If when={page() !== "choose"}>
        <AgentEditor
          mode={page() === "named" ? "named" : "runtime"}
          phone={!!props.phone}
          machineId={props.machineId}
          initial={
            page() === "runtime" && !runtimeMatch() ? initial() : undefined
          }
          initialRuntime={page() === "runtime" ? runtimeMatch() : undefined}
          fixedMachine={!!props.machineId}
          memory={!!props.memory}
          note={said() ? note() : undefined}
          onFollow={!supportsNamed ? props.onFollow : undefined}
          onCreated={(agent) => select(agent.id)}
          onClose={props.onClose}
        />
      </If>
    </>
  );
}

export function ProjectRuntime(props: {
  project: ProjectView;
  phone: boolean;
}) {
  const host = useHost();
  const busy = signal(false);
  async function change(agentId: string | null) {
    const { id: projectId, leaderAgentId: previousAgentId } = props.project;
    busy.set(true);
    await host.action(() =>
      host.call("projects", "setRuntime", {
        projectId,
        previousAgentId: previousAgentId ?? null,
        agentId,
      }),
    );
    busy.set(false);
  }
  return (
    <View style={{ gap: space[4] }}>
      <RuntimeButton
        purpose="project"
        current={props.project.leaderAgentId}
        machineId={props.project.machineId}
        disabled={props.project.archived || busy()}
        phone={props.phone}
        onSelect={(id) => void change(id)}
        onFollow={
          props.project.followsHome ? undefined : () => void change(null)
        }
      />
      <Label variant="caption" tone="muted">
        {props.project.followsHome
          ? localizedText("Following Leader", "跟随 Leader")
          : localizedText("Project override", "此项目单独配置")}
      </Label>
    </View>
  );
}
