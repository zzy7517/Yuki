import {
  type AgentResults,
  type AgentUsage,
  type AgentView,
  agentThinking,
  keptLevel,
  type MachineView,
  type AgentRuntimeInfo,
} from "@yuki/client-contracts";
import { signal } from "nsh";
import { showToast } from "../../../components/toast";
import { formatLocale, uiText } from "../../../i18n";
import { follow, useHost } from "../../../services/host";
import { runtimeName } from "../../../services/machine-refusal";
import type { RuntimeListing } from "../runtimes/listing";

/** 48,213 → "48k": a token count the way a row's meta line says it. */
export function tokens(count: number): string {
  return new Intl.NumberFormat(formatLocale(), {
    notation: "compact",
    maximumFractionDigits: 1,
  })
    .format(count)
    .toLowerCase();
}

export interface AgentRowInput {
  agent: AgentView;
  phone?: boolean;
  listing?: RuntimeListing;
}

interface AgentRow {
  chosen: () => string | undefined;
  saving: () => boolean;
  choose: (next: string) => Promise<void>;
  items: () => { value: string; title: string }[];
  hasModels: () => boolean;
  menuLabel: () => string;
  meta: () => string;
}

export function useAgentRow(props: AgentRowInput): AgentRow {
  const host = useHost();
  follow(() => "usage");
  const usage = (): number | undefined =>
    host
      .section<readonly AgentUsage[]>("usage", "agents")
      ?.find((entry) => entry.agentId === props.agent.id)?.windows["7d"].total;
  const brief = (): string => {
    const first = props.agent.instructions.split("\n").at(0) ?? "";
    return first === "" ? uiText("agentNoInstructions") : first;
  };
  /** The agent's machine, and what it has to run the agent on. */
  const machine = (): MachineView | undefined =>
    props.listing?.machineOf(props.agent.machineId);
  const installed = (): AgentRuntimeInfo[] | null | undefined => {
    const current = machine();
    return current === undefined ? undefined : props.listing?.runtimes(current);
  };
  const runtime = (): AgentRuntimeInfo | undefined =>
    installed()?.find((item) => item.id === props.agent.runtime);
  const hasModels = (): boolean => (runtime()?.models.length ?? 0) > 0;
  /** The choice shown while the host keeps one: the row's own until the host's comes. */
  const chosen = signal<string | undefined>();
  const saving = signal(false);
  async function choose(next: string): Promise<void> {
    const agent = props.agent;
    if (saving() || next === (agent.model ?? "")) {
      return;
    }
    // The level stays where the new model takes it, and goes back to the model's default where
    // not, as in the editor; said in a toast, the row having no place to warn.
    const level = keptLevel(
      agentThinking(agent.runtime, next, { runtimes: installed() }),
      agent.thinkingLevel,
    );
    chosen.set(next);
    saving.set(true);
    const kept = await host.action(async () => {
      const result = await host.call<AgentResults["update"]>(
        "agents",
        "update",
        {
          agentId: agent.id,
          model: next === "" ? null : next,
          ...(level !== agent.thinkingLevel ? { thinkingLevel: level } : {}),
        },
      );
      return result;
    });
    saving.set(false);
    chosen.set(undefined);
    if (
      kept !== undefined &&
      typeof agent.thinkingLevel === "string" &&
      level !== agent.thinkingLevel
    ) {
      showToast({
        title: uiText("thinkingCleared", { level: agent.thinkingLevel }),
      });
    }
  }
  /** The menu's choices for a runtime that names its models: its default, then each of them. */
  const items = (): { value: string; title: string }[] => [
    { value: "", title: uiText("runtimeDefault") },
    ...(runtime()?.models ?? []).map((entry) => ({
      value: `${props.agent.runtime}:${entry.id}`,
      title: entry.name,
    })),
  ];
  const usageLine = (): string => {
    if (props.phone === true) {
      return brief();
    }
    const total = usage() ?? 0;
    return total === 0
      ? ""
      : uiText("agentModelUsage", { usage: tokens(total) });
  };
  const menuLabel = (): string =>
    host.can("agents.resolveRuntime")
      ? `${uiText("agentEdit")} · ${props.agent.name}`
      : props.agent.name;
  /** Under the name: the runtime and the week's tokens off a phone; what the agent is told to
   * be on a phone. A row without a menu says its model, as it has no menu to. */
  const meta = (): string =>
    host.can("agents.resolveRuntime")
      ? [
          runtimeName(props.agent.runtime),
          hasModels() ? undefined : props.agent.model?.replace(/^[^:]+:/u, ""),
          machine()?.name ??
            host.names.machine?.(
              props.agent.machineId ?? host.primaryId() ?? "",
            ),
        ]
          .filter(Boolean)
          .join(" · ")
      : [
          hasModels()
            ? (runtime()?.label ?? runtimeName(props.agent.runtime))
            : (props.agent.model ?? runtimeName(props.agent.runtime)),
          usageLine(),
        ]
          .filter(Boolean)
          .join(" · ");
  return { chosen, saving, choose, items, hasModels, menuLabel, meta };
}
