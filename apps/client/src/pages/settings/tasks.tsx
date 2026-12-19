import type {
  TaskBoardSettings,
  TaskDraftTimeout,
} from "@eta/client-contracts";
import {
  TASK_DRAFT_TIMEOUT_ACTIONS,
  TASK_DRAFT_TIMEOUT_MINUTES,
} from "@eta/client-contracts";
import { signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Field,
  grow,
  Label,
  row,
  Screen,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { ToggleSwitch } from "../../components/toggle-switch";
import { space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { hasProjectChats } from "../../services/project-chats";
import { useHost } from "../../services/host";
import {
  SettingGroup,
  SettingRow,
  settingFieldStyle,
  settingTriggerStyle,
} from "../../ui";
import { emptyStyle } from "./section";

/** The draft timeout's minutes field. */
const minutesWidth = 72;

export function TaskSettings() {
  const host = useHost();
  const layout = Screen();
  const saving = signal(false);
  const reacting = (): boolean =>
    host.section<TaskBoardSettings>("tasks", "settings")?.reactToResults ===
    true;
  async function setReacting(value: boolean): Promise<void> {
    if (saving()) {
      return;
    }
    saving.set(true);
    await host.action(() =>
      host.call("tasks", "setSettings", { reactToResults: value }),
    );
    saving.set(false);
  }
  // Whether an agent's proposal becomes a task at once: the user's standing yes to what a draft
  // would otherwise ask them (`tasks.createTasksDirectly`).
  const creatingDirectly = (): boolean =>
    host.section<TaskBoardSettings>("tasks", "settings")
      ?.createTasksDirectly === true;
  async function setCreatingDirectly(value: boolean): Promise<void> {
    if (saving()) {
      return;
    }
    saving.set(true);
    await host.action(() =>
      host.call("tasks", "setSettings", { createTasksDirectly: value }),
    );
    saving.set(false);
  }
  const autoAnswer = (): boolean =>
    host.section<TaskBoardSettings>("tasks", "settings")?.autoAnswerAsks ??
    false;
  async function setAutoAnswer(value: boolean): Promise<void> {
    if (saving()) {
      return;
    }
    saving.set(true);
    await host.action(() =>
      host.call("tasks", "setSettings", { autoAnswerAsks: value }),
    );
    saving.set(false);
  }
  const timeout = (): TaskDraftTimeout =>
    host.section<TaskBoardSettings>("tasks", "settings")?.draftTimeout ?? {
      enabled: false,
      minutes: TASK_DRAFT_TIMEOUT_MINUTES.default,
      action: "discard",
    };
  async function saveTimeout(change: Partial<TaskDraftTimeout>): Promise<void> {
    if (saving()) {
      return;
    }
    saving.set(true);
    await host.action(() =>
      host.call("tasks", "setSettings", { draftTimeout: change }),
    );
    saving.set(false);
  }
  // The minutes field keeps what is typed until it is committed; what the host kept is shown again.
  const typed = signal<string | undefined>(undefined);
  const minutesInvalid = signal(false);
  const range = {
    min: TASK_DRAFT_TIMEOUT_MINUTES.min,
    max: TASK_DRAFT_TIMEOUT_MINUTES.max,
  };
  async function commitMinutes(): Promise<void> {
    const text = (typed() ?? "").trim();
    typed.set(undefined);
    if (text === "") {
      minutesInvalid.set(false);
      return;
    }
    const value = Number(text);
    if (!Number.isInteger(value) || value < range.min || value > range.max) {
      minutesInvalid.set(true);
      return;
    }
    minutesInvalid.set(false);
    if (value !== timeout().minutes) {
      await saveTimeout({ minutes: value });
    }
  }
  const actionLabel = (action: TaskDraftTimeout["action"]): string =>
    uiText(action === "accept" ? "draftTimeoutAccept" : "draftTimeoutDiscard");
  const minutesStyle = () => ({
    ...settingFieldStyle(minutesWidth, minutesInvalid()),
    // On a phone the field gives the unit its room at the row's end.
    ...(layout() === "phone"
      ? { width: "auto" as const, flexGrow: 1, minWidth: 0 }
      : {}),
  });
  return (
    <View style={grow}>
      <If when={!host.can("tasks.setSettings")}>
        <EmptyState
          size="page"
          width="narrow"
          style={emptyStyle}
          status={host.state().ops.length ? "error" : "loading"}
          loading={uiText("loadingEllipsis")}
          error={{
            title: uiText("taskSettingsUnsupported"),
            description: uiText("loadFailedUnsupported"),
          }}
          empty={{ title: uiText("taskSettingsUnsupported") }}
        />
      </If>
      <If when={host.can("tasks.setSettings")}>
        <SettingGroup title={uiText("taskFollowUp")}>
          <SettingRow
            name={uiText("reactToResults")}
            hint={uiText(
              hasProjectChats(host)
                ? "reactToFreeResultsHint"
                : "reactToResultsHint",
            )}
          >
            <ToggleSwitch
              label={uiText("reactToResults")}
              checked={reacting()}
              disabled={saving()}
              onChange={(checked) => void setReacting(checked)}
            />
          </SettingRow>
          <SettingRow
            name={uiText("taskAsksMakerFirst")}
            hint={uiText("taskAsksHint")}
          >
            <ToggleSwitch
              label={uiText("taskAsksMakerFirst")}
              checked={autoAnswer()}
              disabled={saving()}
              onChange={(value) => void setAutoAnswer(value)}
            />
          </SettingRow>
        </SettingGroup>
        <SettingGroup title={uiText("taskDraftTimeout")}>
          <SettingRow
            name={uiText("createTasksDirectly")}
            hint={uiText("createTasksDirectlyHint")}
          >
            <ToggleSwitch
              label={uiText("createTasksDirectly")}
              checked={creatingDirectly()}
              disabled={saving()}
              onChange={(value) => void setCreatingDirectly(value)}
            />
          </SettingRow>
          <SettingRow
            name={uiText("draftTimeoutEnabled")}
            hint={uiText("draftTimeoutEnabledHint")}
          >
            <ToggleSwitch
              label={uiText("draftTimeoutEnabled")}
              checked={timeout().enabled}
              disabled={saving()}
              onChange={(value) => void saveTimeout({ enabled: value })}
            />
          </SettingRow>
          <SettingRow
            wide
            name={uiText("draftTimeoutMinutes")}
            hint={uiText("draftTimeoutMinutesHint", range)}
            error={
              minutesInvalid()
                ? uiText("draftTimeoutMinutesInvalid", range)
                : undefined
            }
          >
            <View style={{ ...row, gap: space[8] }}>
              <Field
                label={uiText("draftTimeoutMinutes")}
                value={typed() ?? String(timeout().minutes)}
                maxLength={4}
                invalid={minutesInvalid()}
                style={minutesStyle()}
                onChange={(value) => typed.set(value)}
                onSubmit={() => void commitMinutes()}
                onBlur={() => void commitMinutes()}
              />
              <Label variant="small" tone="muted">
                {uiText("draftTimeoutMinutesUnit")}
              </Label>
            </View>
          </SettingRow>
          <SettingRow
            wide
            name={uiText("draftTimeoutAction")}
            hint={uiText("draftTimeoutActionHint")}
          >
            <ActionMenu
              label={uiText("draftTimeoutAction")}
              value={actionLabel(timeout().action)}
              triggerStyle={settingTriggerStyle()}
            >
              <Each of={[...TASK_DRAFT_TIMEOUT_ACTIONS]}>
                {(choice) => (
                  <ActionItem
                    label={actionLabel(choice())}
                    checked={choice() === timeout().action}
                    onSelect={() => {
                      if (choice() !== timeout().action) {
                        void saveTimeout({ action: choice() });
                      }
                    }}
                  />
                )}
              </Each>
            </ActionMenu>
          </SettingRow>
        </SettingGroup>
      </If>
    </View>
  );
}
