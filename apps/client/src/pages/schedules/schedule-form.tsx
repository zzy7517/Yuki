import {
  type AgentView,
  type MachineView,
  type ScheduleIsolation,
  type ScheduleView,
  SCHEDULE_CRON_PRESETS,
  validateCronExpression,
  validateScheduleTimezone,
  type ProjectView,
} from "@yuki/client-contracts";

import { signal, View, type JSX } from "nsh";

import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { agentsForMachine } from "../../services/agent-machine";
import { useHost } from "../../services/host";
import {
  Callout,
  LayoutSelect,
  Segmented,
  ToggleSwitch,
  type Layout,
  Button,
  colors,
  dialogWidth,
  Field,
  Label,
  Modal,
  row,
  SmoothScroll,
  space,
  weight,
} from "../../ui";

const modalHeight = 620;
const selectMenuWidth = 300;
const CUSTOM_PRESET = "custom";

const PRESET_LABELS = {
  everyMinute: "schedulesPresetEveryMinute",
  everyHour: "schedulesPresetEveryHour",
  dailyAtNine: "schedulesPresetDailyAtNine",
  weekdaysAtNine: "schedulesPresetWeekdaysAtNine",
  mondaysAtNine: "schedulesPresetMondaysAtNine",
} as const;

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function presetForCron(cron: string): string {
  const trimmed = cron.trim();
  const hit = SCHEDULE_CRON_PRESETS.find((entry) => entry.cron === trimmed);
  return hit ? hit.id : CUSTOM_PRESET;
}

export function scheduleFormAgents(
  agents: readonly AgentView[],
  machineId: string | undefined,
  primaryId: string | undefined,
): AgentView[] {
  return agentsForMachine(
    agents.filter((agent) => agent.runtimeOnly !== true && !agent.systemRole),
    machineId,
    primaryId,
  );
}

export function ScheduleFormModal(props: {
  layout: Layout;
  editing?: ScheduleView | undefined;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const phone = (): boolean => props.layout === "phone";
  const initial = props.editing;

  const activeProjects = (): ProjectView[] =>
    host
      .projects()
      .filter((entry) => entry.kind === "project" && !entry.archived);
  const machines = (): MachineView[] => host.list<MachineView>("machines");

  const name = signal(initial?.name ?? "");
  const prompt = signal(initial?.prompt ?? "");
  const projectId = signal(initial?.projectId ?? activeProjects()[0]?.id ?? "");
  const agentId = signal(initial?.agentId ?? "");
  const cron = signal(initial?.cron ?? "0 9 * * *");
  const timezone = signal(initial?.timezone ?? defaultTimezone());
  const isolation = signal<ScheduleIsolation>(initial?.isolation ?? "local");
  const archiveOnFinish = signal(initial?.archiveOnFinish ?? true);
  const maxRunsText = signal(
    initial?.maxRuns != null ? String(initial.maxRuns) : "",
  );
  const saving = signal(false);
  const formError = signal("");

  const selectedProject = (): ProjectView | undefined =>
    activeProjects().find((entry) => entry.id === projectId());

  const agentsOnProjectMachine = (machineId: string | undefined): AgentView[] =>
    scheduleFormAgents(host.agents(), machineId, host.primaryId());

  const machineAgents = (): AgentView[] => {
    const proj = selectedProject();
    return agentsOnProjectMachine(
      proj?.machineId ?? proj?.checkouts?.[0]?.machineId ?? undefined,
    );
  };

  const machineLabel = (machineId: string): string => {
    const found = machines().find((entry) => entry.id === machineId);
    return found?.name ?? machineId;
  };

  const projectItems = (): { value: string; title: string }[] =>
    activeProjects().map((proj) => ({
      value: proj.id,
      title:
        proj.machineId !== null &&
        proj.machineId !== "" &&
        machines().length > 1
          ? `${proj.name} · ${machineLabel(proj.machineId)}`
          : proj.name,
    }));

  const agentItems = (): { value: string; title: string }[] => [
    { value: "", title: uiText("schedulesFieldAgentDefault") },
    ...machineAgents().map((agent) => ({
      value: agent.id,
      title: agent.name,
    })),
  ];

  const presetItems = (): { value: string; title: string }[] => [
    ...SCHEDULE_CRON_PRESETS.map((entry) => ({
      value: entry.id,
      title: uiText(
        PRESET_LABELS[entry.id as keyof typeof PRESET_LABELS] ??
          "schedulesPresetCustom",
      ),
    })),
    { value: CUSTOM_PRESET, title: uiText("schedulesPresetCustom") },
  ];

  const cronError = (): string | null => validateCronExpression(cron());
  const tzError = (): string | null => validateScheduleTimezone(timezone());

  async function submit(): Promise<void> {
    if (saving()) {
      return;
    }
    const trimmedPrompt = prompt().trim();
    if (trimmedPrompt === "") {
      formError.set(uiText("schedulesErrorPromptRequired"));
      return;
    }
    const chosenProject = projectId().trim();
    if (chosenProject === "") {
      formError.set(uiText("schedulesErrorProjectRequired"));
      return;
    }
    const cErr = cronError();
    if (cErr !== null) {
      formError.set(cErr);
      return;
    }
    const tErr = tzError();
    if (tErr !== null) {
      formError.set(tErr);
      return;
    }
    let parsedMaxRuns: number | null = null;
    const maxRaw = maxRunsText().trim();
    if (maxRaw !== "") {
      const value = Number(maxRaw);
      if (!Number.isInteger(value) || value <= 0) {
        formError.set(uiText("schedulesErrorMaxRuns"));
        return;
      }
      parsedMaxRuns = value;
    }

    formError.set("");
    saving.set(true);
    try {
      const chosenAgent = agentId().trim();
      const payload = {
        name: name().trim(),
        prompt: trimmedPrompt,
        projectId: chosenProject,
        agentId: chosenAgent === "" ? null : chosenAgent,
        cron: cron().trim(),
        timezone: timezone().trim(),
        isolation: isolation(),
        archiveOnFinish: archiveOnFinish(),
        maxRuns: parsedMaxRuns,
      };
      const result = initial
        ? await host.action(() =>
            host.call("schedules", "update", { id: initial.id, ...payload }),
          )
        : await host.action(() => host.call("schedules", "create", payload));
      if (result) {
        showToast({
          title: uiText(
            initial ? "schedulesToastUpdated" : "schedulesToastCreated",
          ),
        });
        props.onClose();
      }
    } finally {
      saving.set(false);
    }
  }

  return (
    <Modal
      title={uiText(initial ? "schedulesEdit" : "schedulesNew")}
      width={dialogWidth.md}
      height={modalHeight}
      phone={phone()}
      sheet={phone()}
      onClose={props.onClose}
    >
      <View style={{ flex: 1, minHeight: 0 }}>
        <SmoothScroll style={{ flex: 1 }}>
          <View style={{ padding: space[16], gap: space[12] }}>
            <Field
              label={uiText("schedulesFieldName")}
              value={name()}
              placeholder={uiText("schedulesFieldNameHint")}
              onChange={(value) => {
                name.set(value);
              }}
            />

            <Field
              label={uiText("schedulesFieldPrompt")}
              value={prompt()}
              placeholder={uiText("schedulesFieldPromptHint")}
              multiline
              onChange={(value) => {
                prompt.set(value);
              }}
            />

            <View style={{ gap: space[4] }}>
              <Label variant="small" weight={weight.medium}>
                {uiText("schedulesFieldProject")}
              </Label>
              <LayoutSelect
                accessibilityLabel={uiText("schedulesFieldProject")}
                value={projectId()}
                placeholder={uiText("schedulesFieldProjectPick")}
                items={projectItems()}
                menuWidth={selectMenuWidth}
                onChange={({ value }) => {
                  const next = value ?? "";
                  projectId.set(next);
                  const proj = activeProjects().find((p) => p.id === next);
                  const validAgent = agentsOnProjectMachine(
                    proj?.machineId ??
                      proj?.checkouts?.[0]?.machineId ??
                      undefined,
                  ).find((a) => a.id === agentId());
                  if (!validAgent) {
                    agentId.set("");
                  }
                }}
              />
            </View>

            <View style={{ gap: space[4] }}>
              <Label variant="small" weight={weight.medium}>
                {uiText("schedulesFieldAgent")}
              </Label>
              <LayoutSelect
                accessibilityLabel={uiText("schedulesFieldAgent")}
                value={agentId()}
                items={agentItems()}
                menuWidth={selectMenuWidth}
                onChange={({ value }) => {
                  agentId.set(value ?? "");
                }}
              />
            </View>

            <View style={{ gap: space[4] }}>
              <Label variant="small" weight={weight.medium}>
                {uiText("schedulesFieldCadence")}
              </Label>
              <LayoutSelect
                accessibilityLabel={uiText("schedulesFieldCadence")}
                value={presetForCron(cron())}
                items={presetItems()}
                menuWidth={selectMenuWidth}
                onChange={({ value }) => {
                  const found = SCHEDULE_CRON_PRESETS.find(
                    (entry) => entry.id === value,
                  );
                  if (found) {
                    cron.set(found.cron);
                  }
                }}
              />
            </View>

            <View style={{ gap: space[4] }}>
              <Field
                label={uiText("schedulesFieldCron")}
                value={cron()}
                placeholder={uiText("schedulesFieldCronHint")}
                invalid={cronError() !== null}
                onChange={(value) => {
                  cron.set(value);
                }}
              />
              <If when={cronError() !== null}>
                <Label variant="caption" tone="red">
                  {cronError() ?? ""}
                </Label>
              </If>
            </View>

            <View style={{ gap: space[4] }}>
              <Field
                label={uiText("schedulesFieldTimezone")}
                value={timezone()}
                placeholder={uiText("schedulesFieldTimezoneHint")}
                invalid={tzError() !== null}
                onChange={(value) => {
                  timezone.set(value);
                }}
              />
              <If when={tzError() !== null}>
                <Label variant="caption" tone="red">
                  {tzError() ?? ""}
                </Label>
              </If>
            </View>

            <View style={{ gap: space[4] }}>
              <Label variant="small" weight={weight.medium}>
                {uiText("schedulesFieldIsolation")}
              </Label>
              <Segmented<ScheduleIsolation>
                choice
                value={isolation()}
                options={[
                  { value: "local", label: uiText("schedulesIsolationLocal") },
                  {
                    value: "worktree",
                    label: uiText("schedulesIsolationWorktree"),
                  },
                ]}
                onChange={(next) => {
                  isolation.set(next);
                }}
              />
            </View>

            <View
              style={{
                ...row,
                justifyContent: "space-between",
                paddingVertical: space[4],
              }}
            >
              <Label variant="small" weight={weight.medium}>
                {uiText("schedulesFieldArchive")}
              </Label>
              <ToggleSwitch
                label={uiText("schedulesFieldArchive")}
                checked={archiveOnFinish()}
                onChange={(next) => {
                  archiveOnFinish.set(next);
                }}
              />
            </View>

            <Field
              label={uiText("schedulesFieldMaxRuns")}
              value={maxRunsText()}
              placeholder={uiText("schedulesFieldMaxRunsHint")}
              onChange={(value) => {
                maxRunsText.set(value);
              }}
            />

            <If when={formError() !== ""}>
              <Callout tone="danger" title={formError()} />
            </If>
          </View>
        </SmoothScroll>

        <View
          style={{
            ...row,
            justifyContent: "flex-end",
            gap: space[8],
            padding: space[12],
            borderTopWidth: 1,
            borderColor: c().border,
          }}
        >
          <Button
            label={uiText("cancel")}
            tone="ghost"
            onPress={props.onClose}
          />
          <Button
            label={uiText(initial ? "schedulesSave" : "schedulesCreate")}
            tone="primary"
            disabled={saving()}
            onPress={() => void submit()}
          />
        </View>
      </View>
    </Modal>
  );
}
