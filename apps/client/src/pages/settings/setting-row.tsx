import {
  type AgentResults,
  type AgentUsage,
  type AgentView,
  agentThinking,
  keptLevel,
  type MachineView,
  type AgentRuntimeInfo,
} from "@yuki/client-contracts";
import type { IconName } from "../../ui/icons";
import type { RuntimeListing } from "./runtimes/listing";

import { signal, View, type JSX } from "nsh";

import { AgentFace } from "../../components/agent-face";
import { canHover } from "../../ui/pointer";

import { showToast } from "../../components/toast";

import { formatLocale, uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import {
  ListRow,
  settingTriggerStyle,
  ActionItem,
  Button,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  hoverFade,
  StatusDot,
  avatar,
  control,
  icon,
  space,
  weight,
} from "../../ui";
import { ModelSelect } from "../../components/host-model-picker";
import { EntityRow, leadingBoxWidth, StatusLine } from "./section";

/** 48,213 → "48k": a token count the way a row's meta line says it. */
export function tokens(count: number): string {
  return new Intl.NumberFormat(formatLocale(), {
    notation: "compact",
    maximumFractionDigits: 1,
  })
    .format(count)
    .toLowerCase();
}

/** The model menu's width on an agent's row: as wide as a model's name, and no wider. */
const rowModelWidth = 160;

/**
 * One agent in Settings' list. Where the host says what models the agent's runtime can run, the
 * row offers them: a model menu at the row's end (across the row under the name on a phone),
 * the agent's state as a dot beside it, and the way into the editor, where the rest is set,
 * as a pencil beside the menu and as the row itself. A runtime whose model is typed in the
 * editor keeps the row it had: its name, its state and a menu with the way in.
 */
export function AgentSetting(props: {
  agent: AgentView;
  /** Whether this row sits inside a `SettingGroup` card (so its bottom rule is omitted). */
  grouped?: boolean;
  /** The avatar's side: the tablet draws it at 28, the dialog at 24. */
  avatar?: number;
  /** The phone stacks the status under the name and says what the agent wears. */
  phone?: boolean;
  /** What each machine has to run an agent on, as Settings has asked: a row whose runtime's
   * models it knows offers them on the row. */
  listing?: RuntimeListing;
  onPress: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  follow(() => "usage");
  const usage = (): number | undefined =>
    host
      .section<readonly AgentUsage[]>("usage", "agents")
      ?.find((entry) => entry.agentId === props.agent.id)?.windows["7d"].total;
  const brief = (): string =>
    props.agent.instructions.split("\n")[0] || uiText("agentNoInstructions");
  /** The agent's machine, and what it has to run the agent on. */
  const machine = (): MachineView | undefined =>
    props.listing?.machineOf(props.agent.machineId);
  const installed = (): AgentRuntimeInfo[] | null | undefined =>
    machine() ? props.listing?.runtimes(machine()!) : undefined;
  const runtime = (): AgentRuntimeInfo | undefined =>
    installed()?.find((item) => item.id === props.agent.runtime);
  const hasModels = (): boolean => Boolean(runtime()?.models.length);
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
    const kept = await host.action(() =>
      host.call<AgentResults["update"]>("agents", "update", {
        agentId: agent.id,
        model: next || null,
        ...(level !== agent.thinkingLevel ? { thinkingLevel: level } : {}),
      }),
    );
    saving.set(false);
    chosen.set(undefined);
    if (kept && agent.thinkingLevel && level !== agent.thinkingLevel) {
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
  const status = (): { label: string; color: string; running: boolean } => ({
    label:
      props.agent.status === "idle"
        ? uiText("idle")
        : props.agent.status === "working"
          ? uiText("working2")
          : uiText("waitingForInput"),
    color: props.agent.status === "working" ? c().blue : c().faint,
    running: props.agent.status === "working",
  });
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
          props.phone === true
            ? brief()
            : Boolean(usage())
              ? uiText("agentModelUsage", { usage: tokens(usage()!) })
              : "",
        ]
          .filter(Boolean)
          .join(" · ");
  const metaLine = (): JSX.Element => (
    <Label variant="small" tone="muted" lines={1}>
      {meta()}
    </Label>
  );
  /** The row as it was, for an agent whose model is chosen in the editor. */
  const rowAsItWas = (): JSX.Element => (
    <EntityRow
      grouped={props.grouped}
      title={props.agent.name}
      leading={
        <AgentFace id={props.agent.id} size={props.avatar ?? avatar.md} />
      }
      leadingSize={props.phone === true ? leadingBoxWidth : props.avatar}
      stacked={props.phone}
      caret={props.phone}
      meta={metaLine()}
      status={status()}
      menuLabel={
        host.can("agents.resolveRuntime")
          ? `${uiText("agentEdit")} · ${props.agent.name}`
          : props.agent.name
      }
      menu={
        <ActionItem label={uiText("settingsEdit")} onSelect={props.onPress} />
      }
      onPress={props.onPress}
    />
  );
  const side = props.avatar ?? avatar.md;
  /** The row with its model menu. */
  const rowWithMenu = (): JSX.Element => (
    <View
      style={{
        flexShrink: 0,
        borderBottomWidth: props.grouped === true ? 0 : 1,
        borderColor: c().border,
      }}
    >
      {/* The row's pressable part is the name and what is under it; the controls sit beside it,
          over the row's right padding, so a press on the model menu does not open the editor. */}
      <View
        role="button"
        accessibilityLabel={`${props.agent.name}, ${status().label}`}
        onPress={props.onPress}
        hoverStyle={
          canHover ? { backgroundColor: c().selectedSoft } : undefined
        }
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          ...row,
          alignItems: "flex-start",
          minHeight:
            props.phone === true
              ? control.touch
              : space[8] + control.sm + space[8],
          gap: space[8],
          paddingLeft: space[16],
          paddingRight:
            props.phone === true
              ? space[16]
              : space[16] + rowModelWidth + space[8] + control.sm + space[8],
          paddingVertical: space[8],
          cursor: "pointer",
          ...hoverFade(),
        }}
      >
        <View
          style={{
            width: props.phone === true ? leadingBoxWidth : side,
            height: props.phone === true ? leadingBoxWidth : side,
            flexShrink: 0,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <AgentFace id={props.agent.id} size={side} />
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <Label weight={weight.regular}>{props.agent.name}</Label>
          <If when={props.phone}>
            <StatusLine status={status()} />
          </If>
          {metaLine()}
        </View>
        <If when={props.phone}>
          <Icon name="right" size={icon.md} tone="mutedInk" />
        </If>
      </View>
      <If
        when={props.phone}
        else={
          <View
            style={{
              position: "absolute",
              top: space[8],
              right: space[16],
              height: control.sm,
              ...row,
              gap: space[8],
            }}
          >
            <StatusDot color={status().color} />
            <ModelSelect
              value={chosen() ?? props.agent.model ?? ""}
              items={items()}
              placeholder={uiText("runtimeDefault")}
              disabled={saving()}
              onChange={(next) => void choose(next)}
              triggerStyle={settingTriggerStyle(rowModelWidth)}
            />
            <Button
              label={uiText("agentEdit")}
              icon="pencil"
              iconOnly
              tone="ghost"
              size={control.sm}
              tooltip={uiText("agentEdit")}
              onPress={props.onPress}
            />
          </View>
        }
      >
        <View style={{ paddingHorizontal: space[16], paddingBottom: space[8] }}>
          <ModelSelect
            value={chosen() ?? props.agent.model ?? ""}
            items={items()}
            placeholder={uiText("runtimeDefault")}
            disabled={saving()}
            onChange={(next) => void choose(next)}
            triggerStyle={settingTriggerStyle()}
          />
        </View>
      </If>
    </View>
  );
  // Which row it is follows what the host has said: a runtime's models may arrive after the list.
  return (
    <>
      <If when={!hasModels()}>{rowAsItWas()}</If>
      <If when={hasModels()}>{rowWithMenu()}</If>
    </>
  );
}
