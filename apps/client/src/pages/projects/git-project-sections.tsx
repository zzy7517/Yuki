import type {
  ProjectRepoView,
  ProjectView,
  RustAccelerationMode,
} from "@yuki/client-contracts";
import { signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  dialogWidth,
  Field,
  Icon,
  Label,
  Modal,
  RailSection,
  row,
  textFaces,
  textStyle,
} from "../../components";
import { StatusDot } from "../../components/status-dot";
import { showToast } from "../../components/toast";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { ConfirmDialog, FieldDialog } from "../../ui";
import { useHostChoices } from "../hosts/host-choices";
import { useHostConnect } from "../hosts/host-list";
import { RuntimeButton } from "../settings/agents/runtime";
import { LayerPanel } from "../settings/layerfs-panel";
import { GitCheckoutDialog } from "./git-checkout-dialog";
import { projectFailure } from "./project-failure";

/** Repositories section in ProjectDetail for a cross-machine Git project. */
export function GitReposSection(props: {
  project: ProjectView;
  phone: boolean;
  folded: boolean;
  onToggle: () => void;
}) {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const editingBranch = signal<ProjectRepoView | undefined>(undefined);
  const branchDraft = signal("");
  const addingRepo = signal(false);
  const newUrl = signal("");
  const newBranch = signal("");
  const busy = signal(false);
  const error = signal<string | undefined>(undefined);

  const repos = () => props.project.repos ?? [];

  async function saveBranch() {
    const target = editingBranch();
    if (!target || busy()) return;
    busy.set(true);
    error.set(undefined);
    try {
      await host.call("projects", "updateRepo", {
        projectId: props.project.id,
        repoId: target.id,
        defaultBranch: branchDraft().trim() || null,
      });
      editingBranch.set(undefined);
    } catch (problem) {
      error.set(projectFailure(problem).text);
    } finally {
      busy.set(false);
    }
  }

  async function addRepo() {
    if (!newUrl().trim() || busy()) return;
    busy.set(true);
    error.set(undefined);
    try {
      await host.call("projects", "addRepo", {
        projectId: props.project.id,
        remoteUrl: newUrl().trim(),
        defaultBranch: newBranch().trim() || null,
      });
      addingRepo.set(false);
      newUrl.set("");
      newBranch.set("");
    } catch (problem) {
      error.set(projectFailure(problem).text);
    } finally {
      busy.set(false);
    }
  }

  async function removeRepo(repo: ProjectRepoView) {
    if (busy()) return;
    busy.set(true);
    try {
      await host.call("projects", "removeRepo", {
        projectId: props.project.id,
        repoId: repo.id,
      });
    } catch (problem) {
      showToast({
        title: uiText("saveFailed"),
        body: projectFailure(problem).text,
        tone: "red",
      });
    } finally {
      busy.set(false);
    }
  }

  const fieldStyle = () => ({
    height: props.phone ? control.touch : control.lg,
    paddingHorizontal: space[12],
    ...textStyle(type("small")),
    borderColor: c().strong,
  });

  return (
    <RailSection
      label={uiText("gitReposSection")}
      folded={props.folded}
      onToggle={props.onToggle}
    >
      <View style={{ gap: space[8], paddingVertical: space[8] }}>
        <Each of={repos()} key={(one) => one.id}>
          {(repo) => (
            <View style={{ ...row, alignItems: "center", gap: space[8] }}>
              <Icon name="gitBranch" size={icon.md} tone="muted" />
              <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                <Label variant="small" mono lines={1}>
                  {repo().canonicalKey}
                </Label>
                <Label variant="caption" tone="muted" lines={1}>
                  {repo().defaultBranch
                    ? uiText("gitRepoDefaultBranch", {
                        branch: repo().defaultBranch!,
                      })
                    : uiText("gitRepoFollowDefault")}
                </Label>
              </View>
              <If
                when={
                  !props.project.archived && host.can("projects.updateRepo")
                }
              >
                <ActionMenu
                  label={uiText("manageDirectory", { name: repo().name })}
                >
                  <ActionItem
                    label={uiText("gitEditBranch")}
                    onSelect={() => {
                      branchDraft.set(repo().defaultBranch ?? "");
                      error.set(undefined);
                      editingBranch.set(repo());
                    }}
                  />
                  <If
                    when={repos().length > 1 && host.can("projects.removeRepo")}
                  >
                    <ActionItem
                      label={uiText("gitRemoveRepo")}
                      onSelect={() => void removeRepo(repo())}
                    />
                  </If>
                </ActionMenu>
              </If>
            </View>
          )}
        </Each>

        <If when={!props.project.archived && host.can("projects.addRepo")}>
          <View style={{ ...row }}>
            <Button
              label={uiText("gitAddRepo")}
              icon="plus"
              tone="ghost"
              size={props.phone ? control.touch : control.sm}
              onPress={() => {
                newUrl.set("");
                newBranch.set("");
                error.set(undefined);
                addingRepo.set(true);
              }}
            />
          </View>
        </If>
      </View>

      <If when={editingBranch()}>
        <FieldDialog
          title={uiText("gitEditBranch")}
          label={uiText("apGitDefaultBranch")}
          saveLabel={uiText("gitSaveBranch")}
          value={branchDraft()}
          phone={props.phone}
          busy={busy()}
          valid
          error={error()}
          onChange={branchDraft.set}
          onSave={() => void saveBranch()}
          onClose={() => editingBranch.set(undefined)}
        />
      </If>

      <If when={addingRepo()}>
        <Modal
          title={uiText("gitAddRepo")}
          width={dialogWidth.md}
          phone={props.phone}
          overPhoneNavigation
          modalFocus
          onClose={() => addingRepo.set(false)}
        >
          <View style={{ padding: space[16], gap: space[12] }}>
            <Field
              label={uiText("apGitRepoAddress")}
              placeholder={uiText("apGitRepoAddressPlaceholder")}
              value={newUrl()}
              autoFocus={!props.phone}
              onChange={newUrl.set}
              onSubmit={() => void addRepo()}
              style={fieldStyle()}
            />
            <Field
              label={uiText("apGitDefaultBranch")}
              placeholder={uiText("apGitDefaultBranchPlaceholder")}
              value={newBranch()}
              onChange={newBranch.set}
              onSubmit={() => void addRepo()}
              style={fieldStyle()}
            />
            <If when={error()}>
              {(why) => (
                <Label variant="small" tone="red">
                  {why()}
                </Label>
              )}
            </If>
            <View style={{ ...row, justifyContent: "flex-end", gap: space[8] }}>
              <Button
                label={uiText("cancel")}
                exit
                tone="ghost"
                size={props.phone ? control.touch : control.md}
                onPress={() => addingRepo.set(false)}
              />
              <Button
                label={uiText("gitAddRepo")}
                tone="primary"
                size={props.phone ? control.touch : control.md}
                busy={busy()}
                disabled={!newUrl().trim()}
                onPress={() => void addRepo()}
              />
            </View>
          </View>
        </Modal>
      </If>
    </RailSection>
  );
}

/** Per-machine checkouts and settings in ProjectDetail for a cross-machine Git project. */
export function GitMachinesSection(props: {
  project: ProjectView;
  phone: boolean;
  folded: boolean;
  onToggle: () => void;
  onTask: (taskId: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const choices = useHostChoices();
  const connect = useHostConnect();

  const preparing = signal<
    { machineId: string; repo: ProjectRepoView } | undefined
  >(undefined);
  const inspectingMachine = signal<string | undefined>(undefined);
  const unbinding = signal<
    | {
        machineId: string;
        machineName: string;
        repoId: string;
        display: string;
      }
    | undefined
  >(undefined);
  const busy = signal(false);
  const error = signal<string | undefined>(undefined);

  const primaryRepo = () => props.project.repos?.[0];
  const checkoutsFor = (machineId: string) =>
    (props.project.checkouts ?? []).filter(
      (one) => one.machineId === machineId,
    );
  const configFor = (machineId: string) =>
    (props.project.machineConfigs ?? []).find(
      (one) => one.machineId === machineId,
    );

  const machineRows = () =>
    choices()
      .filter((one) => one.machineId !== undefined)
      .map((choice) => {
        const machineId = choice.machineId!;
        const bound = checkoutsFor(machineId);
        const config = configFor(machineId);
        const agent = config?.defaultAgentId
          ? host.agent(config.defaultAgentId)
          : undefined;
        return {
          choice,
          machineId,
          bound,
          config,
          agent,
          ready: bound.length > 0,
        };
      });

  const readyCount = () => machineRows().filter((one) => one.ready).length;
  const unboundCount = () => machineRows().length - readyCount();

  async function saveMachineConfig(
    machineId: string,
    patch: {
      defaultAgentId?: string | null;
      rustAcceleration?: RustAccelerationMode;
    },
  ) {
    if (busy()) return;
    busy.set(true);
    try {
      await host.call("projects", "setMachineConfig", {
        projectId: props.project.id,
        machineId,
        ...patch,
      });
    } catch (problem) {
      showToast({
        title: uiText("saveFailed"),
        body: projectFailure(problem).text,
        tone: "red",
      });
    } finally {
      busy.set(false);
    }
  }

  async function confirmUnbind() {
    const target = unbinding();
    if (!target || busy()) return;
    busy.set(true);
    error.set(undefined);
    try {
      await host.call("projects", "unbindCheckout", {
        projectId: props.project.id,
        repoId: target.repoId,
        machineId: target.machineId,
      });
      unbinding.set(undefined);
      inspectingMachine.set(undefined);
    } catch (problem) {
      error.set(projectFailure(problem).text);
    } finally {
      busy.set(false);
    }
  }

  const inspectedRow = () => {
    const id = inspectingMachine();
    return id ? machineRows().find((one) => one.machineId === id) : undefined;
  };

  return (
    <RailSection
      label={uiText("gitMachinesSection")}
      folded={props.folded}
      onToggle={props.onToggle}
    >
      <View style={{ gap: space[8], paddingVertical: space[8] }}>
        <Label variant="caption" tone="muted">
          {uiText("gitMachinesSummary", {
            ready: readyCount(),
            unbound: unboundCount(),
          })}
        </Label>

        <Each of={machineRows()} key={(item) => item.machineId}>
          {(item) => (
            <View
              style={{
                padding: space[8],
                gap: space[4],
                borderWidth: border.hair,
                borderColor: c().border,
                borderRadius: radius.lg,
                backgroundColor: c().canvas,
              }}
            >
              <View style={{ ...row, alignItems: "center", gap: space[8] }}>
                <StatusDot
                  color={
                    item().choice.up && item().ready ? c().green : c().faint
                  }
                />
                <Label
                  variant="small"
                  weight={weight.medium}
                  lines={1}
                  style={{ flex: 1 }}
                >
                  {item().choice.name}
                </Label>
                <If
                  when={item().ready}
                  else={
                    <Label variant="caption" tone="muted">
                      {item().choice.up
                        ? uiText("gitMachineUnbound")
                        : uiText("gitMachineOffline")}
                    </Label>
                  }
                >
                  <Button
                    label={item().agent?.name ?? uiText("projectActions")}
                    icon="right"
                    tone="ghost"
                    size={control.sm}
                    onPress={() => inspectingMachine.set(item().machineId)}
                  />
                </If>
              </View>

              <If when={item().bound[0]}>
                {(checkout) => (
                  <Label variant="caption" tone="muted" mono lines={1}>
                    {checkout().directory.display}
                  </Label>
                )}
              </If>

              <If when={!item().ready && !props.project.archived}>
                <View style={{ ...row, paddingTop: space[2] }}>
                  <If
                    when={item().choice.up}
                    else={
                      <If when={item().choice.ssh}>
                        {(ssh) => (
                          <Button
                            label={uiText("gitConnectMachine", {
                              name: item().choice.name,
                            })}
                            tone="plain"
                            size={props.phone ? control.touch : control.sm}
                            onPress={() => connect.connect(ssh())}
                          />
                        )}
                      </If>
                    }
                  >
                    <If when={primaryRepo()}>
                      {(repo) => (
                        <Button
                          label={uiText("gitBindOrClone")}
                          accessibilityLabel={uiText("taskMachineSetupAction", {
                            name: item().choice.name,
                          })}
                          icon="plus"
                          tone="plain"
                          size={props.phone ? control.touch : control.sm}
                          onPress={() =>
                            preparing.set({
                              machineId: item().machineId,
                              repo: repo(),
                            })
                          }
                        />
                      )}
                    </If>
                  </If>
                </View>
              </If>
            </View>
          )}
        </Each>
      </View>

      <If when={inspectedRow()}>
        {(entry) => (
          <Modal
            title={uiText("gitMachineConfigTitle", {
              name: entry().choice.name,
            })}
            width={dialogWidth.md}
            phone={props.phone}
            overPhoneNavigation
            modalFocus
            onClose={() => inspectingMachine.set(undefined)}
          >
            <View style={{ padding: space[16], gap: space[16] }}>
              <Each of={props.project.repos ?? []} key={(r) => r.id}>
                {(repo) => {
                  const bound = () =>
                    entry().bound.find((c) => c.repoId === repo().id);
                  return (
                    <View style={{ gap: space[4] }}>
                      <Label variant="caption" tone="muted">
                        {repo().canonicalKey}
                      </Label>
                      <View
                        style={{ ...row, alignItems: "center", gap: space[8] }}
                      >
                        <Label
                          variant="small"
                          mono
                          lines={1}
                          style={{ flex: 1 }}
                        >
                          {bound()?.directory.display ??
                            uiText("gitMachineUnbound")}
                        </Label>
                        <If when={!props.project.archived}>
                          <Button
                            label={uiText(
                              bound() ? "gitChangeCheckout" : "gitBindOrClone",
                            )}
                            tone="plain"
                            size={props.phone ? control.touch : control.sm}
                            onPress={() => {
                              inspectingMachine.set(undefined);
                              preparing.set({
                                machineId: entry().machineId,
                                repo: repo(),
                              });
                            }}
                          />
                        </If>
                      </View>
                      <If when={bound() && !props.project.archived}>
                        <View style={{ ...row }}>
                          <Button
                            label={uiText("gitUnbindCheckout")}
                            tone="ghost"
                            size={props.phone ? control.touch : control.sm}
                            onPress={() => {
                              error.set(undefined);
                              unbinding.set({
                                machineId: entry().machineId,
                                machineName: entry().choice.name,
                                repoId: repo().id,
                                display: bound()!.directory.display,
                              });
                            }}
                          />
                        </View>
                      </If>
                    </View>
                  );
                }}
              </Each>

              <If when={host.can("projects.setMachineConfig")}>
                <View style={{ gap: space[4] }}>
                  <Label variant="caption" tone="muted">
                    {uiText("gitDefaultExecutor")}
                  </Label>
                  <RuntimeButton
                    purpose="worker"
                    current={entry().config?.defaultAgentId ?? null}
                    machineId={entry().machineId}
                    disabled={props.project.archived || busy()}
                    phone={props.phone}
                    onSelect={(agentId) =>
                      void saveMachineConfig(entry().machineId, {
                        defaultAgentId: agentId,
                      })
                    }
                  />
                </View>
              </If>

              <If when={host.can("layerfs.status") && !props.project.archived}>
                <LayerPanel
                  projectId={props.project.id}
                  phone={props.phone}
                  onTask={props.onTask}
                  machineId={entry().machineId}
                  machineName={entry().choice.name}
                  online={entry().choice.up}
                />
              </If>

              <If when={host.can("rustAcceleration.status")}>
                <View style={{ ...row, alignItems: "center", gap: space[12] }}>
                  <Label variant="small" style={{ flex: 1 }}>
                    {uiText("projectRustAccelMode")}
                  </Label>
                  <ActionMenu
                    label={uiText("projectRustAccelSection")}
                    value={uiText(
                      entry().config?.rustAcceleration === "enabled"
                        ? "projectRustAccelEnabled"
                        : entry().config?.rustAcceleration === "disabled"
                          ? "projectRustAccelDisabled"
                          : "projectRustAccelInherit",
                    )}
                    disabled={props.project.archived || busy()}
                  >
                    <ActionItem
                      label={uiText("projectRustAccelInherit")}
                      checked={
                        (entry().config?.rustAcceleration ?? "inherit") ===
                        "inherit"
                      }
                      onSelect={() =>
                        void saveMachineConfig(entry().machineId, {
                          rustAcceleration: "inherit",
                        })
                      }
                    />
                    <ActionItem
                      label={uiText("projectRustAccelEnabled")}
                      checked={entry().config?.rustAcceleration === "enabled"}
                      onSelect={() =>
                        void saveMachineConfig(entry().machineId, {
                          rustAcceleration: "enabled",
                        })
                      }
                    />
                    <ActionItem
                      label={uiText("projectRustAccelDisabled")}
                      checked={entry().config?.rustAcceleration === "disabled"}
                      onSelect={() =>
                        void saveMachineConfig(entry().machineId, {
                          rustAcceleration: "disabled",
                        })
                      }
                    />
                  </ActionMenu>
                </View>
              </If>
            </View>
          </Modal>
        )}
      </If>

      <If when={preparing()}>
        {(target) => (
          <GitCheckoutDialog
            project={props.project}
            repo={target().repo}
            machineId={target().machineId}
            phone={props.phone}
            onBound={() => preparing.set(undefined)}
            onClose={() => preparing.set(undefined)}
          />
        )}
      </If>

      <If when={unbinding()}>
        {(target) => (
          <ConfirmDialog
            title={uiText("gitUnbindCheckoutTitle", {
              name: target().machineName,
            })}
            description={uiText("gitUnbindCheckoutNote", {
              path: target().display,
              name: target().machineName,
            })}
            confirmLabel={uiText("gitUnbindCheckout")}
            tone="danger"
            phone={props.phone}
            busy={busy()}
            error={error()}
            onConfirm={() => void confirmUnbind()}
            onClose={() => unbinding.set(undefined)}
          />
        )}
      </If>
    </RailSection>
  );
}
