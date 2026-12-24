import {
  AGENT_RUNTIMES,
  isAgentRuntime,
  isTaskTierCandidate,
  TASK_DISPATCH_TIERS,
  THINKING_LEVELS,
  type TaskBoardSettings,
  type TaskDispatchTier,
  type TaskTierCandidate,
  type ThinkingLevel,
} from "@yuki/client-contracts";
import { type JSX, signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  Field,
  Label,
  row,
} from "../../components";
import { space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import {
  SettingCell,
  SettingGroup,
  SettingRow,
  settingFieldStyle,
  settingTriggerStyle,
} from "../../ui";
import { candidateLabel } from "../tasks/dispatch";

const names = {
  simple: "dispatchSimple",
  normal: "dispatchNormal",
  complex: "dispatchComplex",
  ultra: "dispatchUltra",
} as const;

interface Edit {
  tier: TaskDispatchTier;
  index: number;
  initial?: TaskTierCandidate;
}

export function DispatchTiers(): JSX.Element {
  const host = useHost();
  const tiers = (): TaskBoardSettings["dispatchTiers"] =>
    host.section<TaskBoardSettings>("tasks", "settings")?.dispatchTiers;
  const saving = signal(false);
  const editing = signal<Edit | null>(null);
  const choices = (tier: TaskDispatchTier): readonly TaskTierCandidate[] =>
    tiers()?.[tier] ?? [];
  async function change(edit: Edit, next?: TaskTierCandidate): Promise<void> {
    const current = tiers();
    if (!current || saving()) {
      return;
    }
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
    saving.set(true);
    const saved = await host.action(async () => {
      await host.call("tasks", "setSettings", {
        dispatchTiers: { ...current, [edit.tier]: entries },
      });
      return true;
    });
    saving.set(false);
    if (saved === true) {
      editing.set(null);
    }
  }

  return (
    <If when={tiers()}>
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
                name={uiText(names[tier()])}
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
                    <SettingRow name={candidateLabel(choice())}>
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
              <If when={editing()?.tier === tier() ? editing() : undefined}>
                {(edit) => (
                  <CandidateEditor
                    initial={edit().initial}
                    saving={saving()}
                    cancel={() => {
                      editing.set(null);
                    }}
                    save={(next) => void change(edit(), next)}
                  />
                )}
              </If>
            </>
          )}
        </Each>
      </SettingGroup>
    </If>
  );
}

// Settings apply across machines. A model may exist only on a remote checkout.
function CandidateEditor(props: {
  initial?: TaskTierCandidate;
  saving: boolean;
  cancel: () => void;
  save: (next: TaskTierCandidate) => void;
}): JSX.Element {
  const runtime = signal<string>(props.initial?.runtime ?? AGENT_RUNTIMES[0]);
  const custom = (): boolean => !AGENT_RUNTIMES.some((id) => id === runtime());
  const model = signal(props.initial?.model ?? "");
  const level = signal<ThinkingLevel | null>(
    props.initial?.thinkingLevel ?? null,
  );
  const select = (id: string): void => {
    if (runtime() === id) {
      return;
    }
    runtime.set(id);
    model.set("");
    level.set(null);
  };
  const candidate = (): TaskTierCandidate | undefined => {
    const id = runtime().trim();
    if (!isAgentRuntime(id)) {
      return undefined;
    }
    const next = {
      runtime: id,
      model: model().trim() || null,
      thinkingLevel: level(),
    };
    return isTaskTierCandidate(next) ? next : undefined;
  };
  return (
    <>
      <SettingRow wide name={uiText("runtime")}>
        <ActionMenu
          label={uiText("runtime")}
          value={custom() ? uiText("runtimeCustom") : runtimeName(runtime())}
          triggerStyle={settingTriggerStyle()}
        >
          <Each of={[...AGENT_RUNTIMES]}>
            {(id) => (
              <ActionItem
                label={runtimeName(id())}
                checked={runtime() === id()}
                onSelect={() => {
                  select(id());
                }}
              />
            )}
          </Each>
          <ActionItem
            label={uiText("runtimeCustom")}
            checked={custom()}
            onSelect={() => {
              if (!custom()) {
                select("acp.");
              }
            }}
          />
        </ActionMenu>
      </SettingRow>
      <If when={custom()}>
        <SettingRow wide name={uiText("dispatchAcp")}>
          <Field
            label={uiText("dispatchAcp")}
            value={runtime()}
            style={settingFieldStyle()}
            onChange={(value) => {
              runtime.set(value);
            }}
          />
        </SettingRow>
      </If>
      <SettingRow
        wide
        name={uiText("model")}
        error={
          !candidate() && isAgentRuntime(runtime())
            ? uiText("dispatchInvalidModel")
            : undefined
        }
      >
        <Field
          label={uiText("model")}
          placeholder={uiText("runtimeDefault")}
          value={model()}
          style={settingFieldStyle()}
          onChange={(value) => {
            model.set(value);
          }}
        />
      </SettingRow>
      <SettingRow wide name={uiText("thinkingLevel")}>
        <ActionMenu
          label={uiText("thinkingLevel")}
          value={level() ?? uiText("modelDefault")}
          triggerStyle={settingTriggerStyle()}
        >
          <ActionItem
            label={uiText("modelDefault")}
            checked={level() === null}
            onSelect={() => {
              level.set(null);
            }}
          />
          <Each of={[...THINKING_LEVELS]}>
            {(id) => (
              <ActionItem
                label={id()}
                checked={level() === id()}
                onSelect={() => {
                  level.set(id());
                }}
              />
            )}
          </Each>
        </ActionMenu>
      </SettingRow>
      <SettingCell
        style={{
          ...row,
          justifyContent: "flex-end",
          gap: space[8],
          padding: space[12],
        }}
      >
        <Button
          label={uiText("cancel")}
          disabled={props.saving}
          tone="ghost"
          onPress={props.cancel}
        />
        <Button
          label={uiText("dispatchSave")}
          disabled={!candidate()}
          busy={props.saving}
          tone="primary"
          onPress={() => {
            const next = candidate();
            if (next) {
              props.save(next);
            }
          }}
        />
      </SettingCell>
    </>
  );
}
