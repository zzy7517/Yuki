import {
  type MachineView,
  type TaskBoardSettings,
  type TaskDraftTimeout,
  defaultBugReviewerForMachine,
  isTaskBranchPrefix,
  TASK_DRAFT_TIMEOUT_ACTIONS,
  TASK_DRAFT_TIMEOUT_MINUTES,
  type DefaultBugReviewer,
} from "@yuki/client-contracts";

import { computed, signal, View, type JSX } from "nsh";

import { EmptyState } from "../../components/empty-state";

import { uiText } from "../../i18n";
import { hasProjectChats } from "../../services/project-chats";
import { useHost } from "../../services/host";
import {
  createFieldValidation,
  ToggleSwitch,
  SettingGroup,
  SettingRow,
  settingFieldStyle,
  settingTriggerStyle,
  ActionItem,
  ActionMenu,
  Field,
  grow,
  Label,
  row,
  Screen,
  SmoothScroll,
  space,
} from "../../ui";
import { ReviewerMenu } from "../tasks/reviewer-menu";
import { DispatchTiers } from "./dispatch-tiers";
import { HostChoices, SettingsHostTabs } from "./host-picker";
import { holdHostWhile } from "./host-switch";
import { SettingsPageContainer } from "./layout";
import type { useSettingsOverview } from "./overview";
import { emptyStyle } from "./section";

/** The draft timeout's minutes field. */
const minutesWidth = 72;

const actionLabel = (action: TaskDraftTimeout["action"]): string =>
  uiText(action === "accept" ? "draftTimeoutAccept" : "draftTimeoutDiscard");

export function TaskSettings(
  props: {
    scope?: ReturnType<typeof useSettingsOverview>["scope"];
    phone?: boolean;
    header?: JSX.Element;
  } = {},
): JSX.Element {
  const host = useHost();
  const layout = Screen();
  const saving = signal(false);
  const promptDraft = signal<string | undefined>();
  holdHostWhile(saving);
  const settings = (): TaskBoardSettings | undefined =>
    host.section<TaskBoardSettings>("tasks", "settings");
  const prefixDraft = signal<string>();
  const prefix = (): string => prefixDraft() ?? settings()?.branchPrefix ?? "";
  const prefixField = createFieldValidation(() =>
    isTaskBranchPrefix(prefix().trim())
      ? undefined
      : uiText("taskPrefixInvalid"),
  );
  async function commitPrefix(): Promise<void> {
    prefixField.reveal();
    if (saving() || !prefixField.valid()) {
      return;
    }
    const branchPrefix = prefix().trim();
    if (branchPrefix !== settings()?.branchPrefix) {
      saving.set(true);
      await host.action(async () => {
        await host.call("tasks", "setSettings", { branchPrefix });
      });
      saving.set(false);
    }
    prefixDraft.set(undefined);
    prefixField.reset();
  }
  const machines = (): MachineView[] =>
    props.scope?.choices() ??
    host
      .list<MachineView>("machines")
      .filter((machine) => machine.status !== "pending");
  const selectedMachine = computed(() => {
    const { scope } = props;
    if (scope && (scope.editId() ?? "") !== "") {
      return scope.target();
    }
    const choices = machines();
    return choices.find((machine) => machine.kind === "primary") ?? choices[0];
  });
  const taskHostScope = props.scope
    ? { ...props.scope, target: selectedMachine }
    : undefined;
  const perHost = (): boolean =>
    settings()?.dispatchTiersByHost !== undefined ||
    settings()?.defaultBugReviewerByHost !== undefined;
  const hasDispatch = (): boolean =>
    settings()?.dispatchTiers !== undefined ||
    settings()?.dispatchTiersByHost !== undefined;
  const hasReviewerSetting = (): boolean =>
    settings()?.defaultBugReviewer !== undefined ||
    settings()?.defaultBugReviewerByHost !== undefined;
  const routingScope = () =>
    perHost() &&
    (hasDispatch() || (hasReviewerSetting() && host.can("tasks.skipBugReview")))
      ? taskHostScope
      : undefined;
  const missingTarget = (): boolean | undefined =>
    routingScope()?.missingTarget();
  const activeMachineId = (): string | undefined =>
    perHost() && missingTarget() !== true
      ? (selectedMachine()?.id ?? host.primaryId())
      : undefined;
  const reviewer = (): DefaultBugReviewer | null | undefined => {
    const current = settings();
    if (!current || !hasReviewerSetting()) {
      return undefined;
    }
    return defaultBugReviewerForMachine(
      current,
      activeMachineId(),
      (agentId) => {
        const agent = host.agent(agentId);
        return agent ? (agent.machineId ?? host.primaryId()) : undefined;
      },
    );
  };
  const reviewerAgent = (): string | undefined => {
    const choice = reviewer();
    return choice && "agentId" in choice ? choice.agentId : undefined;
  };
  const reviewerTier = ():
    | "normal"
    | "ultra"
    | "simple"
    | "complex"
    | undefined => {
    const choice = reviewer();
    return choice && "tier" in choice ? choice.tier : undefined;
  };
  const reacting = (): boolean => settings()?.reactToResults === true;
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
    settings()?.createTasksDirectly === true;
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
  const autoAnswer = (): boolean => settings()?.autoAnswerAsks ?? false;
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
    settings()?.draftTimeout ?? {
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
  const typed = signal<string | undefined>();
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
  const minutesStyle = () => ({
    ...settingFieldStyle(minutesWidth, minutesInvalid()),
    // On a phone the field gives the unit its room at the row's end.
    ...(layout() === "phone"
      ? { width: "auto" as const, flexGrow: 1, minWidth: 0 }
      : {}),
  });
  const phone = (): boolean => props.phone ?? layout() === "phone";
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <SettingsPageContainer phone={phone()}>
        {props.header}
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
          <If when={missingTarget() === true ? routingScope() : undefined}>
            {(scope) => <HostChoices scope={scope()} phone={phone()} />}
          </If>
          <If
            when={
              missingTarget() !== true && machines().length > 1
                ? routingScope()
                : undefined
            }
          >
            {(hostScope) => (
              <View testID="task-host-scope">
                <SettingsHostTabs
                  scope={hostScope()}
                  edit
                  phone={phone()}
                  style={{ marginBottom: space[8] }}
                />
                <Label
                  variant="small"
                  tone="muted"
                  style={{
                    paddingHorizontal: space[16],
                    marginBottom: space[8],
                  }}
                >
                  {uiText("taskHostRoutingHint")}
                </Label>
              </View>
            )}
          </If>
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
          <If when={settings()?.branchPrefix !== undefined}>
            <SettingGroup title={uiText("taskGitBranches")}>
              <SettingRow
                wide
                name={uiText("taskBranchPrefix")}
                hint={uiText("taskPrefixHint")}
                error={prefixField.error()}
              >
                <Field
                  label={uiText("taskBranchPrefix")}
                  value={prefix()}
                  readonly={saving()}
                  invalid={prefixField.error() !== undefined}
                  style={settingFieldStyle(
                    undefined,
                    prefixField.error() !== undefined,
                  )}
                  onChange={(text) => {
                    prefixDraft.set(text);
                  }}
                  onSubmit={() => void commitPrefix()}
                  onBlur={() => void commitPrefix()}
                />
              </SettingRow>
            </SettingGroup>
          </If>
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
                  onChange={(value) => {
                    typed.set(value);
                  }}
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
          <Each
            of={missingTarget() === true ? [] : [activeMachineId() ?? ""]}
            key={(id) => id}
          >
            {(machine) => (
              <>
                <DispatchTiers
                  machineId={machine() || undefined}
                  phone={phone()}
                  promptDraft={promptDraft}
                />
                <If
                  when={
                    reviewer() !== undefined && host.can("tasks.skipBugReview")
                  }
                >
                  <SettingGroup title={uiText("bugReview")}>
                    <SettingRow
                      wide
                      name={uiText("bugReviewDefault")}
                      hint={uiText("bugReviewHint")}
                    >
                      <ReviewerMenu
                        settings
                        machineId={machine() || undefined}
                        agentId={reviewerAgent()}
                        tier={reviewerTier()}
                        disabled={saving()}
                        phone={phone()}
                        onChange={async (defaultBugReviewer) => {
                          if (saving()) {
                            return;
                          }
                          saving.set(true);
                          const machineId = machine() || undefined;
                          await host.action(() =>
                            host.call(
                              "tasks",
                              "setSettings",
                              perHost() &&
                                machineId !== undefined &&
                                machineId !== ""
                                ? {
                                    defaultBugReviewerByHost: {
                                      [machineId]: defaultBugReviewer,
                                    },
                                  }
                                : { defaultBugReviewer },
                            ),
                          );
                          saving.set(false);
                        }}
                      />
                    </SettingRow>
                  </SettingGroup>
                </If>
              </>
            )}
          </Each>
        </If>
      </SettingsPageContainer>
    </SmoothScroll>
  );
}
