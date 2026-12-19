import type { AgentView, ProjectView } from "@eta/client-contracts";
import { signal, View } from "nsh";
import { colors, focusRing, Icon, Label, row } from "../../../components";
import { control, icon, radius, space } from "../../../components/tokens";
import { localizedText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { runtimeName } from "../../../services/machine-refusal";
import { AgentEditor } from "./editor";

export function RuntimeButton(props: {
  current?: string | null | undefined;
  machineId?: string | undefined;
  phone?: boolean | undefined;
  disabled?: boolean | undefined;
  memory?: boolean;
  onSelect: (id: string) => void;
  onFollow?: (() => void) | undefined;
}) {
  const host = useHost();
  const open = signal(false);
  const c = colors();
  const active = () => host.agent(props.current);
  const initial = (): AgentView | undefined => {
    const agent = active();
    return props.machineId &&
      props.machineId !== (agent?.machineId ?? host.primaryId())
      ? undefined
      : agent;
  };
  const label = () => {
    const agent = active();
    if (!agent) return localizedText("Choose runtime", "选择运行配置");
    const machine = agent.machineId ?? host.primaryId();
    return [
      machine ? host.names.machine?.(machine) : undefined,
      runtimeName(agent.runtime),
      agent.model?.replace(/^[^:]+:/u, ""),
      agent.thinkingLevel,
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
          if (!props.disabled) open.set(true);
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
      <If when={open()}>
        <AgentEditor
          phone={!!props.phone}
          machineId={props.machineId}
          initial={initial()}
          fixedMachine={!!props.machineId}
          memory={!!props.memory}
          onFollow={props.onFollow}
          onCreated={(agent) => props.onSelect(agent.id)}
          onClose={() => open.set(false)}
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
