import type { AgentView, MachineView } from "@eta/client-contracts";
import { View } from "nsh";
import {
  Button,
  colors,
  Field,
  grow,
  Icon,
  Label,
  row,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { CheckControl } from "../../components/check-control";
import { EmptyState } from "../../components/empty-state";
import {
  avatar,
  control,
  icon,
  opacity,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { onlyOnMachineNote } from "../../services/agent-machine";
import { runtimeName } from "../../services/machine-refusal";
import { useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";

/** A member row: a finger's row on phones, a list row elsewhere. */
const memberRowHeight = { phone: 52, desktop: 36 } as const;

/** The steward's slot at the end of a row, kept when unticked so the columns line up. */
const stewardColumnWidth = 104;

/**
 * The members of a new chat (after orca's member picker): the agents of the machine the chat's
 * projects are on, and no other, each ticked or not; the steward is chosen on a ticked row. A
 * chat picks one member, whose agent answers. A group chat picks several, and may have a steward
 * or none. A general chat is a chat by necessity: it lives in its one agent's own directory,
 * which is nobody else's, so one agent is picked there and there is no steward to choose.
 * The projects come first, a line each, so it is plain where the chat works and which one of them
 * the members' sessions start in. Where the machine has no agent, the way to make one is here.
 */
export function ConversationMembers(props: {
  /** The agents that can work in this chat: those on its projects' machine. */
  agents: AgentView[];
  /** The projects' machine, as places name it. */
  machineId: string | undefined;
  /**
   * Whether the chat may hold several members, one of them its steward or none. False leaves it
   * one member, picked as a bot's agent is, with no steward to choose.
   */
  several: boolean;
  /** What the chat works in, in its order: each project's name, and where it is. */
  projects: readonly { name: string; path: string }[];
  machineName: string;
  /** The chat's name, typed here; empty lets the host name it. */
  name: string;
  onName: (name: string) => void;
  phone: boolean;
  agentIds: string[];
  stewardId: string | null | undefined;
  onToggleAgent: (id: string) => void;
  onSteward: (id: string | null) => void;
  /** Make an agent on that machine: offered where there is none to pick. */
  onNewAgent: () => void;
}) {
  const host = useHost();
  const load = useLoadState({ targets: () => ["agents"] });
  const c = colors();
  const machines = () => host.list<MachineView>("machines");
  const primaryId = () => machines().find((one) => one.kind === "primary")?.id;
  const agentMeta = (agent: AgentView) => {
    const rt = runtimeName(agent.runtime || "");
    if (props.projects.length > 0 || !agent.machineId) return rt;
    if (agent.machineId === primaryId()) return rt;
    const hostMachine = machines().find((one) => one.id === agent.machineId);
    return hostMachine ? `${rt} · ${hostMachine.name}` : rt;
  };
  return (
    <>
      <View
        style={{
          marginHorizontal: space[16],
          marginTop: space[12],
          gap: space[4],
        }}
      >
        <If
          when={props.projects.length > 0}
          else={
            <View
              style={{
                ...row,
                gap: space[8],
                height: props.phone ? space[24] : undefined,
              }}
            >
              <Icon name="chat" size={icon.md} tone="muted" />
              <Label variant="small" tone="muted" lines={1}>
                {uiText("ngGeneralChat")}
              </Label>
            </View>
          }
        >
          <Each of={props.projects} key={(one) => one.path}>
            {(one, index) => (
              <View
                style={{
                  ...row,
                  gap: space[8],
                  height: props.phone ? space[24] : undefined,
                }}
              >
                <Icon name="folder" size={icon.md} />
                <Label variant="small" lines={1}>
                  {`${one().name} · ${one().path}`}
                </Label>
                {/* The machine is the one they are all on: said once, on the last line. */}
                <If when={index() === props.projects.length - 1}>
                  <Label variant="caption" tone="muted">
                    {props.machineName}
                  </Label>
                </If>
              </View>
            )}
          </Each>
        </If>
      </View>
      <View
        style={{
          paddingHorizontal: space[16],
          paddingTop: space[12],
          paddingBottom: space[8],
          gap: space[4],
        }}
      >
        <Label variant="caption">{uiText("ngName")}</Label>
        <Field
          label={uiText("ngName")}
          placeholder={uiText("ngNamePlaceholder")}
          value={props.name}
          onChange={props.onName}
          style={{
            height: props.phone ? control.touch : control.lg,
            paddingHorizontal: space[12],
            borderWidth: 1,
            borderColor: c().strong,
            backgroundColor: c().canvas,
          }}
        />
      </View>
      <Label
        tone="muted"
        style={{
          paddingHorizontal: space[16],
          paddingTop: space[4],
          paddingBottom: space[8],
        }}
      >
        {uiText(props.several ? "ngGroupWho" : "ngWho")}
      </Label>
      <Each of={props.agents} key={(agent) => agent.id}>
        {(agent, index) => {
          const note = () =>
            onlyOnMachineNote(agent(), props.machineId, machines());
          const disabled = () => note() !== undefined;
          const checked = () =>
            !disabled() && props.agentIds.includes(agent().id);
          const steward = () => !disabled() && props.stewardId === agent().id;
          return (
            <View
              style={{
                ...row,
                height: props.phone
                  ? memberRowHeight.phone
                  : memberRowHeight.desktop,
                gap: space[12],
                marginHorizontal: space[16],
                paddingRight: space[4],
                borderTopWidth: index() === 0 ? 1 : 0,
                borderBottomWidth: 1,
                borderColor: c().border,
              }}
            >
              <CheckControl
                label={agent().name}
                checked={checked()}
                disabled={disabled()}
                onChange={() => {
                  if (!disabled()) props.onToggleAgent(agent().id);
                }}
                hoverStyle={{ backgroundColor: c().selected }}
                size={icon.md}
                indicatorStyle={{
                  borderColor: checked() ? c().ink : c().strong,
                }}
                style={{
                  ...row,
                  ...grow,
                  alignSelf: "stretch",
                  gap: space[12],
                  paddingHorizontal: space[4],
                  cursor: disabled() ? "default" : "pointer",
                  ...(disabled() ? { opacity: opacity.disabled } : {}),
                }}
              >
                <AgentFace id={agent().id} size={avatar.md} />
                <Label style={grow} lines={1}>
                  {agent().name}
                </Label>
                <Label variant="caption" tone="muted">
                  {note() ?? agentMeta(agent())}
                </Label>
              </CheckControl>
              {/* The steward is chosen on its own row; pressed again, the
                  chat has none. Unticked rows keep the slot so the columns
                  line up. A general chat has no slot: its one agent is
                  picked, and there is no steward to choose. */}
              <If when={props.several}>
                <View
                  style={{
                    ...row,
                    justifyContent: "flex-end",
                    width: stewardColumnWidth,
                    flexShrink: 0,
                  }}
                >
                  <If when={checked()}>
                    <Button
                      label={uiText(steward() ? "steward2" : "makeSteward")}
                      tone={steward() ? "primary" : "ghost"}
                      selected={steward()}
                      labelWeight={weight.regular}
                      size={props.phone ? control.touch : control.sm}
                      style={{ paddingHorizontal: space[12] }}
                      // A bot's one agent is its steward, pressed or not: there is nothing to choose.
                      disabled={props.agentIds.length === 1}
                      dimDisabled={false}
                      onPress={() =>
                        props.onSteward(steward() ? null : agent().id)
                      }
                    />
                  </If>
                </View>
              </If>
            </View>
          );
        }}
      </Each>
      <If when={!props.agents.length}>
        <EmptyState
          size="row"
          status={load.shown()}
          loading={uiText("loadingAgents")}
          error={{
            title: uiText("agentsDidNotLoad"),
            retry: load.retry,
            retrying: load.retrying(),
          }}
          empty={{
            title: props.machineName
              ? uiText("ngNoAgents", { name: props.machineName })
              : uiText("ngNoAgentsAny"),
            // The creator opens by itself on coming to a machine with no agent; cancelled, it is
            // opened from here.
            actions: [
              {
                label: uiText("ngNewAgent"),
                icon: "plus",
                onPress: props.onNewAgent,
              },
            ],
          }}
          style={{ padding: space[16] }}
        />
      </If>
    </>
  );
}
