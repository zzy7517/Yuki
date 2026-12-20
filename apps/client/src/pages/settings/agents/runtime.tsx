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
import { SearchField } from "../../../ui";
import { createRovingFocus } from "../../../ui/behaviors";
import { agentAllowedOnMachine } from "../../../services/agent-machine";
import { signal, View } from "nsh";
import { control, icon, radius, space } from "../../../components/tokens";
import { localizedText, uiText, useText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { runtimeName } from "../../../services/machine-refusal";
import { AgentEditor } from "./editor";

const choiceHeight = 224;
export function RuntimeButton(props: {
  purpose?: "leader" | "project" | "worker" | "reply" | undefined;
  onReply?: ((id: string) => void) | undefined;
  modelOverride?: string | undefined;
  onModel?: ((model: string | null) => void) | undefined;
  projectLeaderId?: string | null | undefined;
  current?: string | null | undefined;
  machineId?: string | undefined;
  phone?: boolean | undefined;
  disabled?: boolean | undefined;
  memory?: boolean;
  onSelect: (id: string) => void;
  onFollow?: (() => void) | undefined;
}) {
  const host = useHost();
  const text = useText();
  const page = signal<"choose" | "runtime" | "named" | "model" | undefined>();
  const replying = signal(false);
  const query = signal("");
  const close = () => page.set(undefined);
  const select = (id: string) => {
    if (!props.disabled) {
      if (replying()) props.onReply?.(id);
      else props.onSelect(id);
    }
    close();
  };
  const purpose = () => (replying() ? "reply" : props.purpose);
  const checkedId = () =>
    purpose() === "project" && props.projectLeaderId !== undefined
      ? props.projectLeaderId
      : props.current;
  const title = () =>
    purpose() === "project"
      ? localizedText("Change project Leader", "更换项目 Leader")
      : purpose() === "worker"
        ? localizedText("Choose Worker", "指定 Worker")
        : purpose() === "reply"
          ? localizedText("Switch responder", "切换回复者")
          : uiText("switchLeaderAgent");
  const search = () => query().trim().toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(search());
  const details = (agent: AgentView, model = agent.model) => {
    const machine = agent.machineId ?? host.primaryId();
    return [
      runtimeName(agent.runtime),
      model?.replace(/^[^:]+:/u, ""),
      agent.thinkingLevel,
      machine ? host.names.machine?.(machine) : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
  };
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
          matches(agent.name + " " + details(agent)),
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
  const supportsNamed = () =>
    !!props.purpose &&
    (props.purpose !== "project" || host.can("conversations.setModelOverride"));

  const c = colors();
  const active = () => host.agent(props.current);
  const initial = (): AgentView | undefined => {
    const agent = page() === "runtime" ? host.agent(checkedId()) : active();
    if (page() === "model" && agent)
      return { ...agent, model: props.modelOverride ?? null };
    return props.machineId &&
      props.machineId !== (agent?.machineId ?? host.primaryId())
      ? undefined
      : agent;
  };
  const offlineActive = () => {
    const agent = active();
    return !!agent && offline(agent);
  };
  const label = () => {
    const agent = active();
    if (!agent)
      return props.purpose
        ? title()
        : localizedText("Choose runtime", "选择运行配置");
    return [
      props.purpose && !agent.runtimeOnly ? agent.name : undefined,
      details(agent, props.modelOverride ?? agent.model),
    ]
      .filter(Boolean)
      .join(" · ");
  };
  return (
    <View style={{ minWidth: 0, flexShrink: 1 }}>
      <View
        testID="runtime-picker"
        role="button"
        accessibilityLabel={label()}
        accessibilityState={{ disabled: !!props.disabled }}
        onPress={() => {
          if (props.disabled) return;
          query.set("");
          replying.set(false);
          page.set(supportsNamed() ? "choose" : "runtime");
        }}
        hoverStyle={{ backgroundColor: c().selected }}
        focusVisibleStyle={focusRing(c())}
        style={{
          ...row,
          minWidth: 0,
          gap: space[4],
          paddingHorizontal: space[8],
          height: props.phone ? control.touch : control.md,
          borderRadius: radius.md,
          cursor: "pointer",
        }}
      >
        <Label
          lines={1}
          variant="small"
          tone={props.disabled ? "muted" : "mutedInk"}
          style={{ flexShrink: 1 }}
        >
          {label()}
        </Label>
        <Icon name="down" size={icon.sm} tone="muted" />
      </View>
      <If when={page() === "choose"}>
        <Modal
          title={title()}
          width={dialogWidth.md}
          phone={props.phone}
          overPhoneNavigation
          modalFocus
          onClose={close}
        >
          <View style={{ padding: space[12], gap: space[8], flexShrink: 1 }}>
            <If when={props.onReply}>
              <Button
                size={props.phone ? control.touch : undefined}
                tone="ghost"
                label={
                  replying()
                    ? localizedText("Change project Leader", "更换项目 Leader")
                    : localizedText("Switch responder only", "仅切换回复者")
                }
                onPress={() => replying.set(!replying())}
              />
            </If>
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
                        checked: item().id === checkedId(),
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
                            details(item()),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </Label>
                      </View>
                      <If when={item().id === checkedId()}>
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
            <If
              when={
                !offlineActive() &&
                props.onModel &&
                host.can("conversations.setModelOverride") &&
                initial() &&
                !initial()?.runtimeOnly
              }
            >
              <Button
                size={props.phone ? control.touch : undefined}
                tone="ghost"
                label={
                  props.purpose === "worker"
                    ? localizedText("Model for this task", "仅更改本任务模型")
                    : localizedText("Model for this chat", "仅更改本次聊天模型")
                }
                onPress={() => page.set("model")}
              />
            </If>
            <If when={!replying() && props.onFollow}>
              <Button
                size={props.phone ? control.touch : undefined}
                tone="ghost"
                label={localizedText("Follow Leader", "跟随 Leader")}
                onPress={() => {
                  props.onFollow?.();
                  close();
                }}
              />
            </If>
          </View>
        </Modal>
      </If>
      <If when={page() !== "choose" && page()}>
        <AgentEditor
          mode={
            page() === "model"
              ? "model"
              : page() === "named"
                ? "named"
                : "runtime"
          }
          phone={!!props.phone}
          machineId={props.machineId}
          initial={
            page() === "model" || (page() === "runtime" && !runtimeMatch())
              ? initial()
              : undefined
          }
          initialRuntime={page() === "runtime" ? runtimeMatch() : undefined}
          fixedMachine={!!props.machineId}
          memory={!!props.memory}
          onModel={props.onModel}
          onFollow={!supportsNamed() ? props.onFollow : undefined}
          onCreated={(agent) => select(agent.id)}
          onClose={close}
        />
      </If>
    </View>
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
