import {
  dispatchTiersForMachine,
  TASK_DISPATCH_PROMPT_MAX_LENGTH,
  TASK_DISPATCH_TIERS,
  type MachineView,
  type TaskBoardSettings,
  type TaskDispatchTier,
  type TaskDispatchTiersConfig,
  type TaskTierCandidate,
} from "@yuki/client-contracts";
import { type JSX, type Signal, signal, View } from "nsh";

import { uiText } from "../../i18n";
import { onlyOnMachineNote } from "../../services/agent-machine";
import { useHost } from "../../services/host";
import {
  SettingCell,
  SettingGroup,
  SettingRow,
  Button,
  Field,
  Label,
  row,
  space,
  weight,
} from "../../ui";
import { candidateLabel, tierName } from "../tasks/dispatch";
import { RuntimePicker } from "./agents/runtime";
import { holdHostWhile } from "./host-switch";

/** Height of the custom tier-selection prompt textarea (8px grid). */
const promptHeight = 96;

interface Edit {
  tier: TaskDispatchTier;
  index: number;
  initial?: TaskTierCandidate;
}

export function DispatchTiers(props: {
  machineId?: string | undefined;
  phone?: boolean | undefined;
  promptDraft?: Signal<string | undefined>;
}): JSX.Element {
  const host = useHost();
  const settings = (): TaskBoardSettings | undefined =>
    host.section<TaskBoardSettings>("tasks", "settings");
  const supported = (): boolean =>
    settings()?.dispatchTiers !== undefined ||
    settings()?.dispatchTiersByHost !== undefined;
  const perHost = (): boolean =>
    settings()?.dispatchTiersByHost !== undefined &&
    props.machineId !== undefined;
  const tiers = (): TaskDispatchTiersConfig =>
    dispatchTiersForMachine(settings(), props.machineId);
  const saving = signal(false);
  const savingPrompt = signal(false);
  const editing = signal<Edit | null>(null);
  const localPromptDraft = signal<string | undefined>();
  const promptDraft = props.promptDraft ?? localPromptDraft;
  const savedPrompt = (): string => settings()?.dispatchPrompt ?? "";
  const promptValue = (): string => promptDraft() ?? savedPrompt();
  const promptDirty = (): boolean =>
    promptDraft() !== undefined && promptValue().trim() !== savedPrompt();
  holdHostWhile(() => saving() || savingPrompt() || Boolean(editing()));
  const choices = (tier: TaskDispatchTier): readonly TaskTierCandidate[] =>
    tiers()[tier] ?? [];

  async function savePrompt(): Promise<void> {
    if (!promptDirty() || savingPrompt()) {
      return;
    }
    const next = promptValue().trim();
    savingPrompt.set(true);
    const saved = await host.action(async () => {
      await host.call("tasks", "setSettings", { dispatchPrompt: next });
      return true;
    });
    savingPrompt.set(false);
    if (saved === true) {
      promptDraft.set(undefined);
    }
  }

  async function change(edit: Edit, next?: TaskTierCandidate): Promise<void> {
    if (!supported() || saving()) {
      return;
    }
    const current = tiers();
    const entries = [...choices(edit.tier)];
    if (JSON.stringify(entries[edit.index]) !== JSON.stringify(edit.initial)) {
      editing.set(null);
      host.error.set(uiText("dispatchChanged"));
      return;
    }
    if (next) {
      entries[edit.index] = next;
    } else {
      entries.splice(edit.index, 1);
    }
    const nextTiers: TaskDispatchTiersConfig = {
      ...current,
      [edit.tier]: entries,
    };
    const machineId = props.machineId;
    saving.set(true);
    const saved = await host.action(async () => {
      await host.call(
        "tasks",
        "setSettings",
        perHost() && machineId !== undefined && machineId !== ""
          ? { dispatchTiersByHost: { [machineId]: nextTiers } }
          : { dispatchTiers: nextTiers },
      );
      return true;
    });
    saving.set(false);
    if (saved === true) {
      editing.set(null);
    }
  }

  const rowTitle = (choice: TaskTierCandidate): string => {
    if (!("agentId" in choice)) {
      return candidateLabel(choice);
    }
    const agent = host.agent(choice.agentId);
    return agent ? agent.name : uiText("dispatchDeletedAgent");
  };

  const rowHint = (choice: TaskTierCandidate): string | undefined => {
    if (!("agentId" in choice)) {
      return undefined;
    }
    const agent = host.agent(choice.agentId);
    if (!agent) {
      return uiText("dispatchDeletedAgentHint");
    }
    const crossMachine = onlyOnMachineNote(
      agent,
      props.machineId,
      host.list<MachineView>("machines"),
    );
    const runtimeSummary = candidateLabel({
      runtime: agent.runtime,
      model: agent.model,
      thinkingLevel: agent.thinkingLevel,
    });
    return [crossMachine, runtimeSummary].filter(Boolean).join(" · ");
  };

  return (
    <If when={supported()}>
      <SettingGroup title={uiText("dispatchTiers")}>
        <SettingCell style={{ padding: space[16] }}>
          <Label variant="small" tone="muted">
            {uiText("dispatchHint")}
          </Label>
        </SettingCell>
        <Each of={[...TASK_DISPATCH_TIERS]}>
          {(tier) => (
            <>
              <SettingRow
                name={tierName(tier())}
                hint={
                  choices(tier()).length > 0
                    ? undefined
                    : uiText("dispatchHidden")
                }
              >
                <Button
                  icon="plus"
                  tone="ghost"
                  label={uiText("dispatchAdd")}
                  accessibilityLabel={uiText("dispatchAddTo", { tier: tier() })}
                  disabled={saving() || Boolean(editing())}
                  onPress={() => {
                    editing.set({
                      tier: tier(),
                      index: choices(tier()).length,
                    });
                  }}
                />
              </SettingRow>
              <Each of={choices(tier())}>
                {(choice, index) => {
                  const edit = (): Edit => ({
                    tier: tier(),
                    index: index(),
                    initial: choice(),
                  });
                  return (
                    <SettingRow
                      name={rowTitle(choice())}
                      hint={rowHint(choice())}
                    >
                      <View style={{ ...row, gap: space[4] }}>
                        <Button
                          label={uiText("dispatchEdit")}
                          icon="pencil"
                          iconOnly
                          tone="ghost"
                          disabled={saving() || Boolean(editing())}
                          onPress={() => {
                            editing.set(edit());
                          }}
                        />
                        <Button
                          label={uiText("dispatchRemove")}
                          icon="trash"
                          iconOnly
                          tone="ghost"
                          disabled={saving() || Boolean(editing())}
                          onPress={() => void change(edit())}
                        />
                      </View>
                    </SettingRow>
                  );
                }}
              </Each>
            </>
          )}
        </Each>
        <If when={settings()?.dispatchPrompt !== undefined}>
          <SettingCell
            style={{
              paddingHorizontal: space[16],
              paddingVertical: space[12],
              gap: space[8],
            }}
          >
            <Label variant="small" weight={weight.medium}>
              {uiText("dispatchPrompt")}
            </Label>
            <Field
              multiline
              label={uiText("dispatchPrompt")}
              placeholder={uiText("dispatchPromptPlaceholder")}
              value={promptValue()}
              maxLength={TASK_DISPATCH_PROMPT_MAX_LENGTH}
              onChange={promptDraft.set}
              style={{ height: promptHeight, padding: space[12] }}
            />
            <View
              style={{
                ...row,
                justifyContent: "space-between",
                alignItems: "center",
                gap: space[12],
                flexWrap: "wrap",
              }}
            >
              <Label
                variant="small"
                tone="muted"
                style={{ flex: 1, minWidth: 0 }}
              >
                {uiText("dispatchPromptHint")}
              </Label>
              <Button
                label={uiText("save")}
                tone="primary"
                busy={savingPrompt()}
                disabled={savingPrompt() || !promptDirty()}
                onPress={() => void savePrompt()}
              />
            </View>
          </SettingCell>
        </If>
      </SettingGroup>
      <If when={editing()}>
        {(edit) => {
          const initial = edit().initial;
          return (
            <RuntimePicker
              purpose={perHost() ? "worker" : undefined}
              current={
                initial && "agentId" in initial ? initial.agentId : undefined
              }
              initialRuntimeSpec={
                initial && "runtime" in initial ? initial : undefined
              }
              machineId={props.machineId}
              disabled={saving()}
              phone={props.phone}
              onSelect={(agentId) => {
                const currentEdit = edit();
                const picked = host.agent(agentId);
                if (picked?.runtimeOnly === true) {
                  void change(currentEdit, {
                    runtime: picked.runtime,
                    model: picked.model,
                    thinkingLevel: picked.thinkingLevel,
                    ...(picked.profileId !== undefined &&
                    picked.profileId !== null &&
                    picked.profileId !== ""
                      ? { profileId: picked.profileId }
                      : {}),
                  });
                  return;
                }
                void change(currentEdit, { agentId });
              }}
              onSelectRuntime={(spec) => {
                void change(edit(), spec);
              }}
              onClose={() => {
                editing.set(null);
              }}
            />
          );
        }}
      </If>
    </If>
  );
}
