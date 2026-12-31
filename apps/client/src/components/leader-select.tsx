import type { AgentView, MachineView } from "@yuki/client-contracts";
import { mentionLabel } from "@yuki/client-contracts/composer-target";
import { computed, type JSX, type ViewStyle } from "nsh";
import type { SelectItem } from "nsh/base";

import { uiText } from "../i18n";
import { useHost } from "../services/host";
import { canLead, leaderCandidates } from "../services/leader";
import { LayoutSelect, avatar, control, space } from "../ui";
import { AgentFace } from "./agent-face";

/** The picker's popup, wide enough for a disambiguated name. */
const popupWidth = 288;

/**
 * Who a project's Leader is, chosen among the agents that run on the project's machine: a
 * dropdown (a sheet on a phone) with a search, each agent's face and name, and the chosen one
 * ticked. Where the machine has no agent, it says so and offers the agent creator
 * (`onCreateAgent`). `value` is an agent id; one that cannot run on the machine is not shown as
 * chosen (the host refuses it), so the field reads "No Leader yet" until another is picked.
 *
 * An agent that cannot be a Leader (the host's `canLead`: a Leader session cannot be opened on
 * its runtime) is still listed, after the others and dimmed, saying so: it cannot be picked.
 * Where the machine's agents are all like that, the list says that instead, and still offers
 * the agent creator.
 */
export function LeaderSelect(props: {
  value: string | undefined;
  /** The project's machine; this computer where left out. */
  machineId: string | undefined;
  onChange: (agentId: string) => void;
  triggerStyle?: ViewStyle;
  disabled?: boolean;
  /** Opens the agent creator on the machine, where there is nobody to choose from. */
  onCreateAgent?: () => void;
  /** The name it is announced by; "Leader" where left out. */
  accessibilityLabel?: string;
  /** The agents to list, where the caller already has them; else those on the machine. */
  candidates?: () => AgentView[];
}): JSX.Element {
  const host = useHost();
  const candidates =
    props.candidates ??
    ((): AgentView[] =>
      leaderCandidates(
        host.people(),
        props.machineId,
        host.list<MachineView>("machines").find((one) => one.kind === "primary")
          ?.id,
      ));
  /** The rows in the order drawn: those that can be a Leader by name, then the rest. */
  const rows = computed((): AgentView[] => {
    const all = candidates();
    return [
      ...all.filter((agent) => canLead(agent)),
      ...all.filter((agent) => !canLead(agent)),
    ];
  });
  /** The machine has agents, and not one of them can be a Leader. */
  const noneCanLead = (): boolean => rows().length > 0 && !canLead(rows()[0]);
  // Two agents of one name are told apart as `@` tells them: by the start of their id.
  const items = computed((): SelectItem[] =>
    noneCanLead()
      ? []
      : rows().map(
          (agent): SelectItem => ({
            value: agent.id,
            title: mentionLabel(agent, rows()),
            disabled: !canLead(agent),
          }),
        ),
  );
  /**
   * What the empty list says: the machine's name, as a person knows it, for "no agent on it yet";
   * a project with no folder yet is on no machine, and says to link one.
   */
  const machine = (): string => {
    if (props.machineId === "") {
      return uiText("noFolderTitle");
    }
    return props.machineId !== undefined && props.machineId !== ""
      ? (host
          .list<MachineView>("machines")
          .find((one) => one.id === props.machineId)?.name ?? props.machineId)
      : uiText("sshHostThisComputer");
  };
  const emptyText = (): string => {
    if (props.machineId === "") {
      return machine();
    }
    return noneCanLead()
      ? uiText("leaderNoneCapable", { machine: machine() })
      : uiText("leaderNoneOnMachine", { machine: machine() });
  };
  return (
    <LayoutSelect
      accessibilityLabel={props.accessibilityLabel ?? uiText("leaderPick")}
      disabled={props.disabled}
      items={items()}
      value={props.value ?? null}
      placeholder={uiText("leaderUnset")}
      searchable
      searchPlaceholder={uiText("leaderPickSearch")}
      menuWidth={popupWidth}
      offset={space[2]}
      itemStyle={{ minHeight: control.md }}
      triggerStyle={props.triggerStyle}
      renderLeading={(id) => <AgentFace id={id} size={avatar.sm} />}
      disabledText={uiText("leaderCantLead")}
      emptyText={items().length === 0 ? emptyText() : undefined}
      emptyAction={
        props.onCreateAgent
          ? { label: uiText("leaderNewAgent"), onPress: props.onCreateAgent }
          : undefined
      }
      onChange={({ value }) => {
        if (value !== null && value !== "") {
          props.onChange(value);
        }
      }}
    />
  );
}
