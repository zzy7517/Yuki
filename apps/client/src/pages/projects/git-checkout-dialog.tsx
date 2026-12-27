import {
  remoteUrlForProtocol,
  type CloneView,
  type DiscoveredCheckoutView,
  type PlaceFailure,
  type PlacesResults,
  type ProjectRepoView,
  type ProjectResults,
  type ProjectView,
  type SshHostView,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  signal,
  untracked,
  View,
  type JSX,
} from "nsh";

import { shownWhile } from "../../ui/pending";
import { Spinner } from "../../ui/spinner";
import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import {
  Callout,
  Disclosure,
  DownloadProgressBar,
  Segmented,
  Button,
  colors,
  dialogWidth,
  Field,
  grow,
  Icon,
  Label,
  Modal,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
  border,
  control,
  icon,
  radius,
  space,
  weight,
  FormField,
} from "../../ui";

import { useHostChoices, type HostChoice } from "../hosts/host-choices";
import { useHostConnect } from "../hosts/host-list";
import { FolderBrowser, FolderIconButton } from "./add/folder-browser";
import { cloneFailureText, placeFailure } from "./place-errors";
import { projectFailure } from "./project-failure";

const browserHeight = 480;

/**
 * Prepare a Git project's repository checkout on a specific machine:
 * - If offline: prompts to connect first.
 * - If matching existing checkout(s) are discovered: highlights one-click reuse, with
 *   browse/clone tucked into a Disclosure.
 * - Otherwise: defaults to shallow clone (with protocol toggle and parent picker) or
 *   manual folder browse. Never clones without explicit user confirmation.
 */
export function GitCheckoutDialog(props: {
  project: ProjectView;
  repo: ProjectRepoView;
  machineId: string;
  phone: boolean;
  onBound: (project: ProjectView) => void;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const choices = useHostChoices();
  const connect = useHostConnect();
  follow(() => "places");

  const hostChoice = (): HostChoice | undefined =>
    choices().find((one) => one.machineId === props.machineId);
  const machineName = (): string =>
    hostChoice()?.name ??
    host.names.machine?.(props.machineId) ??
    props.machineId;
  const isPrimary = (): boolean => props.machineId === host.primaryId();
  const online = (): boolean => {
    const choice = hostChoice();
    if (!choice) {
      return isPrimary();
    }
    return choice.up;
  };
  const sshHost = (): SshHostView | undefined => hostChoice()?.ssh;

  const discovering = signal(false);
  const candidates = signal<DiscoveredCheckoutView[]>([]);
  const selectedPath = signal("");
  const mode = signal<"clone" | "browse">("clone");
  const protocol = signal<"https" | "ssh">(
    props.repo.remoteUrl.startsWith("git@") ||
      props.repo.remoteUrl.startsWith("ssh://")
      ? "ssh"
      : "https",
  );
  const parent = signal("");
  const folderName = signal(props.repo.name);
  const pickingParent = signal(false);
  const binding = signal(false);
  const cloning = signal(false);
  const clone = signal<CloneView | undefined>();
  const lastCloneFailure = signal<PlaceFailure | undefined>();
  const error = signal<string | undefined>();

  let alive = true;
  cleanup(() => {
    alive = false;
  });

  // Discover existing checkouts and default clone parent once the machine is online.
  effect(() => {
    if (!online()) {
      return;
    }
    let active = true;
    cleanup(() => {
      active = false;
    });
    if (host.can("projects.discoverCheckouts")) {
      discovering.set(true);
      void host
        .call<ProjectResults["discoverCheckouts"]>(
          "projects",
          "discoverCheckouts",
          {
            projectId: props.project.id,
            machineId: props.machineId,
          },
        )
        .then(
          (res) => {
            if (!active || !alive) {
              return;
            }
            const matched = res.candidates.filter(
              (one) => one.repoId === props.repo.id,
            );
            candidates.set(matched);
            const first = matched.at(0);
            if (first !== undefined) {
              selectedPath.set(first.path);
            }
          },
          () => undefined,
        )
        .finally(() => {
          if (active && alive) {
            discovering.set(false);
          }
        });
    }
    if (host.can("places.capabilities") && untracked(parent) === "") {
      void host
        .call<PlacesResults["capabilities"]>("places", "capabilities", {
          machineId: isPrimary() ? undefined : props.machineId,
        })
        .then(
          (caps) => {
            if (active && alive && untracked(parent) === "") {
              parent.set(caps.cloneParent.path);
            }
          },
          () => undefined,
        );
    }
  });

  const currentClone = computed<CloneView | undefined>(() => {
    const mine = clone();
    if (!mine) {
      return;
    }
    return (
      host
        .list<CloneView>("places", "clones")
        .find((one) => one.id === mine.id) ?? mine
    );
  });

  async function bindPath(path: string, cloned: boolean): Promise<void> {
    if (binding()) {
      return;
    }
    binding.set(true);
    error.set(undefined);
    try {
      const preferredUrl = remoteUrlForProtocol(
        props.repo.remoteUrl,
        protocol(),
      );
      const res = await host.call<ProjectResults["bindCheckout"]>(
        "projects",
        "bindCheckout",
        {
          projectId: props.project.id,
          repoId: props.repo.id,
          machineId: props.machineId,
          path,
          ...(cloned && preferredUrl !== null && preferredUrl !== ""
            ? { preferredRemoteUrl: preferredUrl }
            : {}),
        },
      );
      showToast({
        title: uiText(cloned ? "gitClonedAndBound" : "gitCheckoutBound"),
        body: res.checkout.directory.display,
        tone: "green",
      });
      props.onBound(res.project);
    } catch (problem) {
      error.set(projectFailure(problem).text);
    } finally {
      binding.set(false);
    }
  }

  effect(() => {
    const now = currentClone();
    if (!now || now.status === "running") {
      return;
    }
    clone.set(undefined);
    cloning.set(false);
    if (now.status === "done") {
      lastCloneFailure.set(undefined);
      void bindPath(now.target.path, true);
      return;
    }
    if (now.status === "cancelled") {
      return;
    }
    const failure = now.failure ?? { code: "other" };
    lastCloneFailure.set(failure);
    error.set(cloneFailureText(failure));
  });

  async function stopClone(): Promise<void> {
    const mine = untracked(clone);
    if (!mine || !host.can("places.cancelClone")) {
      return;
    }
    clone.set(undefined);
    cloning.set(false);
    await host
      .call("places", "cancelClone", { cloneId: mine.id })
      .catch(() => {});
  }

  const cloneUrl = (): string =>
    remoteUrlForProtocol(props.repo.remoteUrl, protocol()) ??
    props.repo.remoteUrl;

  async function startClone(overrideProtocol?: "https" | "ssh"): Promise<void> {
    if (cloning() || binding()) {
      return;
    }
    if (overrideProtocol) {
      protocol.set(overrideProtocol);
    }
    if (parent().trim() === "") {
      return;
    }
    error.set(undefined);
    lastCloneFailure.set(undefined);
    cloning.set(true);
    try {
      const targetUrl =
        remoteUrlForProtocol(props.repo.remoteUrl, protocol()) ??
        props.repo.remoteUrl;
      const result = await host.call<PlacesResults["clone"]>(
        "places",
        "clone",
        {
          machineId: isPrimary() ? undefined : props.machineId,
          url: targetUrl,
          protocol: protocol(),
          parent: parent().trim(),
          name: folderName().trim() || props.repo.name,
          ...(props.repo.defaultBranch !== null &&
          props.repo.defaultBranch !== ""
            ? { branch: props.repo.defaultBranch }
            : {}),
          shallow: true,
        },
      );
      clone.set(result.clone);
    } catch (problem) {
      cloning.set(false);
      const failure = placeFailure(problem);
      lastCloneFailure.set(failure);
      error.set(cloneFailureText(failure));
    }
  }

  const showingDiscover = shownWhile(() => discovering());
  const showingClone = shownWhile(() => cloning());
  const busy = (): boolean => cloning() || binding();

  const fieldStyle = () => ({
    height: props.phone ? control.touch : control.lg,
    paddingHorizontal: space[12],
    ...textStyle(type("small")),
    borderColor: c().strong,
  });

  const cloneAndBrowse = (): JSX.Element => (
    <View style={{ gap: space[12] }}>
      <Segmented
        value={mode()}
        options={[
          {
            value: "clone" as const,
            label: uiText("gitCloneTab", { name: machineName() }),
          },
          { value: "browse" as const, label: uiText("gitBrowseTab") },
        ]}
        onChange={(next) => {
          if (busy()) {
            return;
          }
          error.set(undefined);
          mode.set(next);
        }}
      />

      <If when={mode() === "clone"}>
        <View style={{ gap: space[12] }}>
          <View style={{ gap: space[4] }}>
            <Label variant="caption" tone="muted">
              {uiText("gitRepoSource")}
            </Label>
            <Label variant="small" mono lines={1}>
              {cloneUrl()}
            </Label>
          </View>

          <View style={{ gap: space[4] }}>
            <Label variant="caption" tone="muted">
              {uiText("gitCloneProtocol")}
            </Label>
            <Segmented
              value={protocol()}
              options={[
                { value: "https" as const, label: uiText("gitProtocolHttps") },
                { value: "ssh" as const, label: uiText("gitProtocolSsh") },
              ]}
              onChange={(next) => {
                if (!busy()) {
                  protocol.set(next);
                }
              }}
            />
          </View>

          <FormField label={uiText("apParentFolder")}>
            <View style={{ ...row, gap: space[8], alignItems: "center" }}>
              <Field
                label={uiText("apParentFolder")}
                placeholder={uiText("apParentPlaceholderHost")}
                value={parent()}
                onChange={parent.set}
                onSubmit={() => void startClone()}
                style={{ ...fieldStyle(), flex: 1, minWidth: 0 }}
              />
              <FolderIconButton
                icon="folder"
                label={uiText("apChooseFolder")}
                onPress={() => {
                  pickingParent.set(true);
                }}
              />
            </View>
          </FormField>

          <FormField label={uiText("apFolderName")}>
            <Field
              label={uiText("apFolderName")}
              value={folderName()}
              onChange={folderName.set}
              onSubmit={() => void startClone()}
              style={fieldStyle()}
            />
          </FormField>

          <Label variant="caption" tone="muted">
            {uiText("gitCloneShallowNote", { name: machineName() })}
          </Label>

          <If when={cloning() ? currentClone()?.progress : undefined}>
            {(progress) => (
              <View style={{ gap: space[4] }}>
                <Label variant="caption" tone="muted">
                  {progress().phase}
                </Label>
                <DownloadProgressBar value={progress().percent ?? undefined} />
              </View>
            )}
          </If>

          <View
            style={{
              ...row,
              justifyContent: "flex-end",
              gap: space[8],
              paddingTop: space[4],
            }}
          >
            <If
              when={cloning()}
              else={
                <Button
                  label={uiText("cancel")}
                  exit
                  tone="ghost"
                  size={props.phone ? control.touch : control.md}
                  disabled={binding()}
                  onPress={props.onClose}
                />
              }
            >
              <Button
                label={uiText("gitCloneCancel")}
                tone="ghost"
                size={props.phone ? control.touch : control.md}
                onPress={() => void stopClone()}
              />
            </If>
            <Button
              label={uiText(showingClone() ? "apCloning" : "gitCloneStart")}
              tone="primary"
              size={props.phone ? control.touch : control.md}
              busy={busy()}
              disabled={parent().trim() === ""}
              onPress={() => void startClone()}
            />
          </View>
        </View>
      </If>

      <If when={mode() === "browse"}>
        <View style={{ height: browserHeight }}>
          <FolderBrowser
            machineId={isPrimary() ? undefined : props.machineId}
            phone={props.phone}
            confirmLabel={uiText("gitUseThisFolder")}
            onPick={(folder) => void bindPath(folder.path, false)}
            onCancel={() => {
              mode.set("clone");
            }}
          />
        </View>
      </If>
    </View>
  );

  return (
    <Modal
      title={uiText("gitPrepareTitle", { name: machineName() })}
      width={
        pickingParent() || mode() === "browse" ? dialogWidth.lg : dialogWidth.md
      }
      phone={props.phone}
      overPhoneNavigation
      modalFocus
      dismissible={!busy()}
      onClose={() => {
        if (cloning()) {
          void stopClone();
        }
        props.onClose();
      }}
    >
      <If
        when={pickingParent()}
        else={
          <SmoothScroll style={grow} scrollbar={false}>
            <View style={{ padding: space[16], gap: space[12] }}>
              <If when={!online()}>
                <Callout
                  tone="warning"
                  title={uiText("gitOfflinePrepareNote", {
                    name: machineName(),
                  })}
                  actions={
                    <If when={sshHost()}>
                      {(ssh) => (
                        <Button
                          label={uiText("gitConnectMachine", {
                            name: machineName(),
                          })}
                          tone="primary"
                          size={props.phone ? control.touch : control.sm}
                          onPress={() => {
                            void connect.connect(ssh());
                          }}
                        />
                      )}
                    </If>
                  }
                />
              </If>

              <If when={online() && showingDiscover()}>
                <View style={{ ...row, alignItems: "center", gap: space[8] }}>
                  <Spinner size={icon.md} />
                  <Label variant="small" tone="muted">
                    {uiText("gitDiscovering")}
                  </Label>
                </View>
              </If>

              <If when={online() && !discovering() && candidates().length > 0}>
                <View style={{ gap: space[12] }}>
                  <Label variant="small" tone="muted">
                    {uiText("gitFoundExisting", { name: machineName() })}
                  </Label>
                  <Each of={candidates()} key={(item) => item.path}>
                    {(item) => {
                      const chosen = (): boolean =>
                        selectedPath() === item().path;
                      return (
                        <View
                          role="radio"
                          accessibilityLabel={item().display}
                          accessibilityState={{ checked: chosen() }}
                          onPress={() => {
                            selectedPath.set(item().path);
                          }}
                          style={{
                            ...row,
                            alignItems: "center",
                            gap: space[8],
                            padding: space[12],
                            borderWidth: border.hair,
                            borderColor: chosen() ? c().ink : c().border,
                            borderRadius: radius.lg,
                            backgroundColor: chosen()
                              ? c().selectedSoft
                              : c().canvas,
                            cursor: "pointer",
                          }}
                        >
                          <Icon name="gitBranch" size={icon.md} tone="muted" />
                          <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                            <Label variant="small" mono lines={1}>
                              {item().display}
                            </Label>
                            <Label variant="caption" tone="muted" lines={1}>
                              {[item().canonicalKey, item().branch ?? undefined]
                                .filter(Boolean)
                                .join(" · ")}
                            </Label>
                          </View>
                          <If when={chosen()}>
                            <Icon name="check" size={icon.sm} />
                          </If>
                        </View>
                      );
                    }}
                  </Each>

                  <View
                    style={{
                      ...row,
                      justifyContent: "flex-end",
                      gap: space[8],
                    }}
                  >
                    <Button
                      label={uiText("cancel")}
                      exit
                      tone="ghost"
                      size={props.phone ? control.touch : control.md}
                      disabled={busy()}
                      onPress={props.onClose}
                    />
                    <Button
                      label={uiText("gitUseThisFolder")}
                      tone="primary"
                      size={props.phone ? control.touch : control.md}
                      busy={binding()}
                      disabled={!selectedPath()}
                      onPress={() => void bindPath(selectedPath(), false)}
                    />
                  </View>

                  <Disclosure.Root>
                    <Disclosure.Trigger
                      label={uiText("gitOtherFolderOrClone")}
                    />
                    <Disclosure.Content style={{ paddingTop: space[8] }}>
                      {cloneAndBrowse()}
                    </Disclosure.Content>
                  </Disclosure.Root>
                </View>
              </If>

              <If
                when={online() && !discovering() && candidates().length === 0}
              >
                <View style={{ gap: space[12] }}>
                  <Label variant="small" tone="muted">
                    {uiText("gitCloneNoExisting", { name: machineName() })}
                  </Label>
                  {cloneAndBrowse()}
                </View>
              </If>

              <If when={error()}>
                {(why) => (
                  <View
                    role="alert"
                    accessibilityLiveRegion="assertive"
                    style={{ gap: space[8] }}
                  >
                    <Label variant="small" tone="red">
                      {why()}
                    </Label>
                    <If when={lastCloneFailure()?.code === "auth"}>
                      <View style={{ ...row, gap: space[8] }}>
                        <Button
                          label={uiText(
                            protocol() === "ssh"
                              ? "gitSwitchToHttps"
                              : "gitSwitchToSsh",
                          )}
                          tone="plain"
                          size={props.phone ? control.touch : control.sm}
                          onPress={() =>
                            void startClone(
                              protocol() === "ssh" ? "https" : "ssh",
                            )
                          }
                        />
                      </View>
                    </If>
                  </View>
                )}
              </If>
            </View>
          </SmoothScroll>
        }
      >
        <View style={{ height: browserHeight }}>
          <FolderBrowser
            machineId={isPrimary() ? undefined : props.machineId}
            phone={props.phone}
            start={parent() || undefined}
            confirmLabel={uiText("apChooseFolder")}
            onPick={(folder) => {
              parent.set(folder.path);
              pickingParent.set(false);
            }}
            onCancel={() => {
              pickingParent.set(false);
            }}
          />
        </View>
      </If>
    </Modal>
  );
}
