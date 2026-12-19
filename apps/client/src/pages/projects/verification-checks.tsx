import {
  MAX_CHECK_COMMAND_LENGTH,
  MAX_CHECK_NAME_LENGTH,
  MAX_PROJECT_CHECKS,
  type ProjectVerificationCheck,
  type ProjectVerificationCheckInput,
  type ProjectView,
} from "@eta/client-contracts";
import { signal, View } from "nsh";
import { Button, colors, Field, Label, Modal, row } from "../../components";
import { showToast } from "../../components/toast";
import { ToggleSwitch } from "../../components/toggle-switch";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { Badge, ConfirmDialog, FormField } from "../../ui";

export function ProjectVerificationChecks(props: {
  project: ProjectView;
  phone: boolean;
}) {
  const host = useHost();
  const c = colors();
  const saving = signal(false);
  const editing = signal<
    | { mode: "add" }
    | { mode: "edit"; check: ProjectVerificationCheck }
    | undefined
  >(undefined);
  const removing = signal<ProjectVerificationCheck | undefined>(undefined);
  const draftName = signal("");
  const draftCommand = signal("");
  const draftEnabled = signal(true);
  const formError = signal("");

  const checks = () => props.project.verificationChecks ?? [];
  const disabled = () => saving() || props.project.archived;

  function openAdd() {
    draftName.set("");
    draftCommand.set("");
    draftEnabled.set(true);
    formError.set("");
    editing.set({ mode: "add" });
  }

  function openEdit(check: ProjectVerificationCheck) {
    draftName.set(check.name);
    draftCommand.set(check.command);
    draftEnabled.set(check.enabled);
    formError.set("");
    editing.set({ mode: "edit", check });
  }

  async function saveList(next: ProjectVerificationCheckInput[]) {
    if (saving()) return false;
    saving.set(true);
    formError.set("");
    try {
      await host.call("projects", "update", {
        projectId: props.project.id,
        verificationChecks: next,
      });
      showToast({
        title: uiText("projectCheckSavedToast"),
        tone: "green",
      });
      return true;
    } catch (problem: unknown) {
      const msg = problemText(problem, host.names);
      if (editing()) {
        formError.set(msg);
      } else {
        showToast({
          title: uiText("saveFailed"),
          body: msg,
          tone: "red",
        });
      }
      return false;
    } finally {
      saving.set(false);
    }
  }

  async function submitDialog() {
    const name = draftName().trim();
    const command = draftCommand().trim();
    if (!name || !command) return;
    const current = editing();
    if (!current) return;
    const existing = checks();
    const next: ProjectVerificationCheckInput[] =
      current.mode === "add"
        ? [
            ...existing,
            {
              name,
              command,
              enabled: draftEnabled(),
            },
          ]
        : existing.map((item) =>
            item.id === current.check.id
              ? {
                  id: item.id,
                  name,
                  command,
                  enabled: draftEnabled(),
                  timeoutMs: item.timeoutMs,
                }
              : item,
          );
    const ok = await saveList(next);
    if (ok) editing.set(undefined);
  }

  async function toggleEnabled(
    target: ProjectVerificationCheck,
    enabled: boolean,
  ) {
    const next = checks().map((item) =>
      item.id === target.id ? { ...item, enabled } : item,
    );
    await saveList(next);
  }

  async function confirmRemove() {
    const target = removing();
    if (!target) return;
    const next = checks().filter((item) => item.id !== target.id);
    const ok = await saveList(next);
    if (ok) removing.set(undefined);
  }

  const dialogValid = () =>
    draftName().trim().length > 0 && draftCommand().trim().length > 0;

  return (
    <View
      testID="project-verification-checks"
      style={{ paddingTop: space[4], gap: space[8] }}
    >
      <Label variant="caption" tone="muted">
        {uiText("projectChecksHint")}
      </Label>
      <If
        when={checks().length > 0}
        else={
          <Label variant="caption" tone="muted">
            {uiText("projectChecksEmpty")}
          </Label>
        }
      >
        <View style={{ borderWidth: 1, borderColor: c().border }}>
          <Each of={checks()} key={(item) => item.id}>
            {(item, index) => (
              <View
                testID={`project-check-row:${item().id}`}
                style={{
                  paddingHorizontal: space[8],
                  paddingVertical: space[8],
                  gap: space[4],
                  borderTopWidth: index() === 0 ? 0 : 1,
                  borderColor: c().border,
                }}
              >
                <View style={{ ...row, alignItems: "center", gap: space[8] }}>
                  <Label
                    variant="small"
                    weight={weight.medium}
                    lines={1}
                    style={{ flex: 1, minWidth: 0 }}
                  >
                    {item().name}
                  </Label>
                  <If when={!item().enabled}>
                    <Badge
                      size="caption"
                      label={uiText("projectCheckDisabledBadge")}
                    />
                  </If>
                  <ToggleSwitch
                    label={uiText("projectCheckEnabledLabel")}
                    checked={item().enabled}
                    disabled={disabled()}
                    onChange={(next) => void toggleEnabled(item(), next)}
                  />
                </View>
                <View style={{ ...row, alignItems: "center", gap: space[4] }}>
                  <Label
                    variant="caption"
                    tone="muted"
                    mono
                    lines={1}
                    style={{ flex: 1, minWidth: 0 }}
                  >
                    {item().command}
                  </Label>
                  <Button
                    label={uiText("projectCheckEdit")}
                    tooltip={uiText("projectCheckEdit")}
                    icon="pencil"
                    iconOnly
                    tone="ghost"
                    size={props.phone ? control.touch : control.sm}
                    iconSize={icon.sm}
                    disabled={disabled()}
                    onPress={() => openEdit(item())}
                  />
                  <Button
                    label={uiText("projectCheckRemove")}
                    tooltip={uiText("projectCheckRemove")}
                    icon="trash"
                    iconOnly
                    tone="ghost"
                    size={props.phone ? control.touch : control.sm}
                    iconSize={icon.sm}
                    disabled={disabled()}
                    onPress={() => removing.set(item())}
                  />
                </View>
              </View>
            )}
          </Each>
        </View>
      </If>

      <If
        when={checks().length < MAX_PROJECT_CHECKS && !props.project.archived}
      >
        <View style={{ ...row, justifyContent: "flex-start" }}>
          <Button
            label={uiText("projectCheckAdd")}
            icon="plus"
            size={props.phone ? control.touch : control.md}
            disabled={disabled()}
            onPress={openAdd}
          />
        </View>
      </If>

      <If when={editing()}>
        {(current) => (
          <Modal
            title={uiText(
              current().mode === "add" ? "projectCheckAdd" : "projectCheckEdit",
            )}
            phone={props.phone}
            sheet={props.phone}
            onClose={() => {
              if (!saving()) editing.set(undefined);
            }}
          >
            <View style={{ padding: space[16], gap: space[12] }}>
              <FormField label={uiText("projectCheckNameLabel")}>
                <Field
                  label={uiText("projectCheckNameLabel")}
                  placeholder={uiText("projectCheckNamePlaceholder")}
                  maxLength={MAX_CHECK_NAME_LENGTH}
                  value={draftName()}
                  onChange={(value) => {
                    draftName.set(value);
                    if (formError()) formError.set("");
                  }}
                  onSubmit={() => {
                    if (dialogValid()) void submitDialog();
                  }}
                />
              </FormField>
              <FormField
                label={uiText("projectCheckCommandLabel")}
                error={formError() || undefined}
              >
                <Field
                  label={uiText("projectCheckCommandLabel")}
                  placeholder={uiText("projectCheckCommandPlaceholder")}
                  maxLength={MAX_CHECK_COMMAND_LENGTH}
                  value={draftCommand()}
                  onChange={(value) => {
                    draftCommand.set(value);
                    if (formError()) formError.set("");
                  }}
                  onSubmit={() => {
                    if (dialogValid()) void submitDialog();
                  }}
                />
              </FormField>
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space[12],
                }}
              >
                <Label variant="small">
                  {uiText("projectCheckEnabledLabel")}
                </Label>
                <ToggleSwitch
                  label={uiText("projectCheckEnabledLabel")}
                  checked={draftEnabled()}
                  disabled={saving()}
                  onChange={draftEnabled.set}
                />
              </View>
              <View
                style={{
                  ...row,
                  justifyContent: "flex-end",
                  gap: space[8],
                  paddingTop: space[8],
                }}
              >
                <Button
                  label={uiText("cancel")}
                  exit
                  tone="ghost"
                  size={props.phone ? control.touch : control.md}
                  disabled={saving()}
                  onPress={() => editing.set(undefined)}
                />
                <Button
                  label={uiText("projectCheckSave")}
                  tone="primary"
                  size={props.phone ? control.touch : control.md}
                  busy={saving()}
                  disabled={!dialogValid() || saving()}
                  onPress={() => void submitDialog()}
                />
              </View>
            </View>
          </Modal>
        )}
      </If>

      <If when={removing()}>
        {(target) => (
          <ConfirmDialog
            title={uiText("projectCheckRemoveTitle")}
            description={uiText("projectCheckRemoveBody", {
              name: target().name,
            })}
            confirmLabel={uiText("projectCheckRemove")}
            tone="danger"
            phone={props.phone}
            busy={saving()}
            onConfirm={() => void confirmRemove()}
            onClose={() => {
              if (!saving()) removing.set(undefined);
            }}
          />
        )}
      </If>
    </View>
  );
}
