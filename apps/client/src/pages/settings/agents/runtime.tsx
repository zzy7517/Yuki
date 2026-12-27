import {
  AGENT_RUNTIMES,
  type AgentView,
  type MachineView,
  type RuntimeProfileView,
  type TaskTierRuntimeCandidate,
} from "@yuki/client-contracts";

import { AgentFace } from "../../../components/agent-face";
import {
  RuntimeMark,
  runtimeHasMark,
  shownRuntimeModel,
} from "../../../components/runtime-mark";
import {
  SearchField,
  Button,
  colors,
  dialogWidth,
  focusRing,
  Icon,
  Label,
  Modal,
  row,
  SmoothScroll,
  avatar,
  control,
  icon,
  radius,
  space,
} from "../../../ui";
import { createRovingFocus } from "../../../ui/behaviors";
import { agentAllowedOnMachine } from "../../../services/agent-machine";
import { type JSX, signal, View } from "nsh";

import { localizedText, uiText, useText } from "../../../i18n";
import { useFeatures } from "../../../services/features";
import { follow, useHost } from "../../../services/host";
import { canLead } from "../../../services/leader";
import { runtimeName } from "../../../services/machine-refusal";
import { AgentEditor } from "./editor";

const choiceHeight = 224;
interface PickerProps {
  /** Omit the purpose for an existing runtime configuration. */
  purpose?: "leader" | "worker" | "reviewer" | "chat" | "switch" | undefined;
  modelOverride?: string | undefined;
  current?: string | null | undefined;
  machineId?: string | undefined;
  phone?: boolean | undefined;
  disabled?: boolean | undefined;
  memory?: boolean;
  /**
   * The choice configures the global Leader: an agent or runtime the host says cannot be one
   * is left out, each saying why. A Worker's or a chat's choice leaves them all in.
   */
  leader?: boolean;
  /** The runtime name becomes its brand mark. */
  markRuntime?: boolean;
  /** When set, only this runtime id swaps its visible name for a mark. */
  markRuntimeId?: string;
  onSelect: (id: string) => void;
}

function pickerTitle(purpose: PickerProps["purpose"]): string {
  switch (purpose) {
    case "leader":
      return uiText("switchLeaderAgent");
    case "reviewer":
      return uiText("bugReviewChoose");
    case "worker":
      return localizedText("Choose Worker", "指定 Worker");
    case "chat":
      return localizedText("New chat", "新建聊天");
    case "switch":
      return uiText("switchAgent");
    default:
      return localizedText("Choose runtime", "选择运行配置");
  }
}

function profileLabelOf(
  agent: AgentView,
  host: ReturnType<typeof useHost>,
): string | undefined {
  if (
    agent.profileId === undefined ||
    agent.profileId === null ||
    agent.profileId === ""
  ) {
    return undefined;
  }
  const found = host
    .list<RuntimeProfileView>("runtimeProfiles")
    .find((one) => one.id === agent.profileId);
  if (!found || found.cleanupState) {
    return localizedText("Removed account", "已删除账号");
  }
  return found.label;
}

function runtimeDetails(
  agent: AgentView,
  host: ReturnType<typeof useHost>,
  model = agent.model,
): string {
  const machine = agent.machineId ?? host.primaryId();
  return [
    runtimeName(agent.runtime),
    profileLabelOf(agent, host),
    shownRuntimeModel(model),
    agent.thinkingLevel,
    machine !== undefined && machine !== ""
      ? host.names.machine?.(machine)
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function RuntimeButton(props: PickerProps): JSX.Element {
  const host = useHost();
  const features = useFeatures();
  const c = colors();
  follow(() => (features.runtimeProfiles() ? "runtimeProfiles" : undefined));
  const open = signal(false);
  const current = (): AgentView | undefined => host.agent(props.current);
  const marked = (): boolean => {
    const agent = current();
    if (
      props.markRuntime !== true ||
      !agent ||
      !runtimeHasMark(agent.runtime)
    ) {
      return false;
    }
    return (
      props.markRuntimeId === undefined || agent.runtime === props.markRuntimeId
    );
  };
  const label = (): string => {
    const agent = current();
    if (!agent) {
      return pickerTitle(props.purpose);
    }
    return [
      props.purpose && agent.runtimeOnly !== true ? agent.name : undefined,
      runtimeDetails(agent, host, props.modelOverride ?? agent.model),
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const visible = (): string => {
    const agent = current();
    if (!agent || props.markRuntime !== true) {
      return label();
    }
    const machine = agent.machineId ?? host.primaryId();
    return [
      props.purpose && agent.runtimeOnly !== true ? agent.name : undefined,
      marked() ? undefined : runtimeName(agent.runtime),
      profileLabelOf(agent, host),
      shownRuntimeModel(props.modelOverride ?? agent.model),
      agent.thinkingLevel,
      machine !== undefined && machine !== ""
        ? host.names.machine?.(machine)
        : undefined,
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
        accessibilityState={{ disabled: props.disabled === true }}
        onPress={() => {
          if (props.disabled === true) {
            return;
          }
          open.set(true);
        }}
        hoverStyle={{ backgroundColor: c().selected }}
        focusVisibleStyle={focusRing(c())}
        style={{
          ...row,
          minWidth: 0,
          gap: space[4],
          paddingHorizontal: space[8],
          height: props.phone === true ? control.touch : control.md,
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
            tone={props.disabled === true ? "muted" : "mutedInk"}
            style={{ flexShrink: 1 }}
          >
            {visible()}
          </Label>
        </If>
        <Icon name="down" size={icon.sm} tone="muted" />
      </View>
      <If when={open()}>
        <RuntimePicker
          {...props}
          onClose={() => {
            open.set(false);
          }}
        />
      </If>
    </View>
  );
}

export function RuntimePicker(
  props: PickerProps & {
    onClose: () => void;
    beforeChoices?: () => JSX.Element;
    initialRuntimeSpec?: TaskTierRuntimeCandidate | undefined;
    onSelectRuntime?: (choice: TaskTierRuntimeCandidate) => void;
  },
): JSX.Element {
  const host = useHost();
  const c = colors();
  const text = useText();
  const supportsNamed = !!props.purpose;
  const page = signal<"choose" | "runtime" | "named">(
    supportsNamed ? "choose" : "runtime",
  );
  const query = signal("");
  const select = (id: string): void => {
    if (props.disabled === true) {
      return;
    }
    props.onSelect(id);
    props.onClose();
  };
  const initial = (): AgentView | undefined => {
    const agent = host.agent(props.current);
    return props.machineId !== undefined &&
      props.machineId !== "" &&
      props.machineId !== (agent?.machineId ?? host.primaryId())
      ? undefined
      : agent;
  };
  const search = (): string => query().trim().toLowerCase();
  const matches = (value: string): boolean =>
    value.toLowerCase().includes(search());
  const offline = (agent: AgentView): boolean =>
    host
      .list<MachineView>("machines")
      .some(
        (m) =>
          m.id === agent.machineId && m.kind === "ssh" && m.status !== "online",
      );
  // Only a choice of the global Leader needs one that can lead; a project's runtime is a default
  // executor and recipient, not a Leader, and a Worker's or a chat's is not one either.
  const forLeader = (): boolean =>
    props.leader === true || props.purpose === "leader";
  const noLeader = (agent: AgentView): boolean =>
    forLeader() && !canLead(agent);
  const custom = (): AgentView[] =>
    host
      .people()
      .filter(
        (agent) =>
          agent.runtimeOnly !== true &&
          agentAllowedOnMachine(agent, props.machineId, host.primaryId()) &&
          matches(`${agent.name} ${runtimeDetails(agent, host)}`),
      );
  const roving = createRovingFocus({
    orientation: "vertical",
    items: () =>
      custom().map((one) => ({
        id: one.id,
        disabled: offline(one) || noLeader(one),
      })),
  });
  const runtimeMatch = () =>
    search()
      ? AGENT_RUNTIMES.find((id) => matches(runtimeName(id)))
      : undefined;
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
            {props.beforeChoices?.()}
            <If when={!props.beforeChoices || props.disabled !== true}>
              <SearchField
                autoFocus={props.phone !== true}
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
                    size={props.phone === true ? control.touch : undefined}
                    tone="ghost"
                    icon="plus"
                    label={uiText("newAgent")}
                    onPress={() => {
                      page.set("named");
                    }}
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
                          disabled: offline(item()) || noLeader(item()),
                        }}
                        ref={(node) => {
                          roving.register(item().id, node);
                        }}
                        focusable={roving.isTabStop(item().id)}
                        onPress={() => {
                          if (!offline(item()) && !noLeader(item())) {
                            select(item().id);
                          }
                        }}
                        hoverStyle={{ backgroundColor: c().selectedSoft }}
                        focusVisibleStyle={focusRing(c(), "inset")}
                        style={{
                          ...row,
                          minHeight: control.touch,
                          paddingHorizontal: space[8],
                          gap: space[8],
                          cursor:
                            offline(item()) || noLeader(item())
                              ? "default"
                              : "pointer",
                          borderRadius: radius.md,
                        }}
                      >
                        <AgentFace id={item().id} />
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Label
                            lines={1}
                            tone={
                              offline(item()) || noLeader(item())
                                ? "muted"
                                : "ink"
                            }
                          >
                            {item().name}
                          </Label>
                          <Label lines={1} tone="muted" variant="caption">
                            {[
                              offline(item())
                                ? uiText("machineOffline")
                                : undefined,
                              noLeader(item())
                                ? uiText("leaderCantLeadReason")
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
                        ? localizedText(
                            "No matching agents",
                            "没有匹配的智能体",
                          )
                        : uiText("settingsNoAgents")}
                    </Label>
                  </If>
                </View>
              </SmoothScroll>
              <Label variant="small" tone="muted">
                {text("runtimes")}
              </Label>
              <Button
                size={props.phone === true ? control.touch : undefined}
                label={
                  runtimeMatch()
                    ? runtimeName(runtimeMatch() ?? "")
                    : localizedText(
                        "Choose runtime and model",
                        "选择运行时和模型",
                      )
                }
                icon="cpu"
                onPress={() => {
                  page.set("runtime");
                }}
              />
            </If>
          </View>
        </Modal>
      </If>
      <If when={page() !== "choose"}>
        <AgentEditor
          mode={page() === "named" ? "named" : "runtime"}
          phone={props.phone === true}
          machineId={props.machineId}
          initial={
            page() === "runtime" && !runtimeMatch() && !props.initialRuntimeSpec
              ? initial()
              : undefined
          }
          initialRuntime={page() === "runtime" ? runtimeMatch() : undefined}
          initialRuntimeSpec={
            page() === "runtime" && !runtimeMatch()
              ? props.initialRuntimeSpec
              : undefined
          }
          fixedMachine={props.machineId !== undefined && props.machineId !== ""}
          memory={props.memory === true}
          leader={forLeader()}
          onSelectRuntime={
            page() === "runtime" && props.onSelectRuntime
              ? (choice): void => {
                  if (props.disabled === true) {
                    return;
                  }
                  props.onSelectRuntime?.(choice);
                }
              : undefined
          }
          onCreated={(agent) => {
            select(agent.id);
          }}
          onClose={props.onClose}
        />
      </If>
    </>
  );
}
