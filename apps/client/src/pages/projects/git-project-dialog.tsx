import {
  sanitizeGitRemote,
  type ProjectResults,
  type SanitizeGitRemoteResult,
  type ProjectView,
} from "@yuki/client-contracts";
import { signal, View, type JSX } from "nsh";

import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  Callout,
  Disclosure,
  Button,
  colors,
  dialogWidth,
  Field,
  grow,
  Label,
  Modal,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
  control,
  space,
  createFieldValidation,
  FormField,
} from "../../ui";

import { projectFailure } from "./project-failure";

interface ExtraRepoRow {
  id: number;
  url: string;
  branch: string;
}

/**
 * Create a cross-machine Git project without forcing a machine binding up front.
 * Shows only Repository URL and Project Name by default; default branch and multi-repo
 * additions are disclosed on demand.
 */
export function GitProjectDialog(props: {
  phone: boolean;
  onAdded: (projectId: string) => void;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const url = signal("");
  const name = signal("");
  const nameTouched = signal(false);
  const defaultBranch = signal("");
  const extras = signal<ExtraRepoRow[]>([]);
  let nextExtraId = 1;
  const busy = signal(false);
  const error = signal<string | undefined>();

  const parsedPrimary = (): SanitizeGitRemoteResult | undefined => {
    const raw = url().trim();
    if (raw === "") {
      return undefined;
    }
    return sanitizeGitRemote(raw);
  };

  const urlField = createFieldValidation(() => {
    const raw = url().trim();
    if (raw === "") {
      return uiText("apGitUrlRequired");
    }
    const result = sanitizeGitRemote(raw);
    if (!result.ok) {
      if (result.code === "remote_has_credentials") {
        return uiText("gitRemoteHasCredentials");
      }
      if (result.code === "unsupported_protocol") {
        return uiText("gitUnsupportedProtocol");
      }
      return uiText("gitInvalidRemote");
    }
    return undefined;
  });

  const duplicate = (): ProjectView | undefined => {
    const result = parsedPrimary();
    if (!result || !result.ok) {
      return undefined;
    }
    return host
      .projects()
      .find(
        (one) =>
          !one.archived &&
          one.mode === "git" &&
          one.repos?.some((r) => r.canonicalKey === result.canonicalKey),
      );
  };

  const valid = (): boolean => {
    const primary = parsedPrimary();
    if (!primary || !primary.ok) {
      return false;
    }
    for (const extra of extras()) {
      if (extra.url.trim() === "") {
        continue;
      }
      if (!sanitizeGitRemote(extra.url).ok) {
        return false;
      }
    }
    return true;
  };

  function onUrlChange(next: string): void {
    url.set(next);
    error.set(undefined);
    if (!nameTouched()) {
      const parsed = sanitizeGitRemote(next);
      if (parsed.ok) {
        name.set(parsed.repoName);
      }
    }
  }

  function addExtra(): void {
    extras.update((list) => [
      ...list,
      { id: nextExtraId++, url: "", branch: "" },
    ]);
  }

  function updateExtra(id: number, patch: Partial<ExtraRepoRow>): void {
    extras.update((list) =>
      list.map((one) => (one.id === id ? { ...one, ...patch } : one)),
    );
    error.set(undefined);
  }

  function removeExtra(id: number): void {
    extras.update((list) => list.filter((one) => one.id !== id));
  }

  async function submit(): Promise<void> {
    if (busy()) {
      return;
    }
    urlField.reveal();
    if (!valid()) {
      return;
    }
    busy.set(true);
    error.set(undefined);
    try {
      const repos = [
        {
          remoteUrl: url().trim(),
          defaultBranch: defaultBranch().trim() || null,
        },
        ...extras()
          .filter((one) => one.url.trim() !== "")
          .map((one) => ({
            remoteUrl: one.url.trim(),
            defaultBranch: one.branch.trim() || null,
          })),
      ];
      const { project } = await host.call<ProjectResults["createGit"]>(
        "projects",
        "createGit",
        {
          ...(name().trim() ? { name: name().trim() } : {}),
          repos,
        },
      );
      showToast({
        title: uiText("apGitCreated"),
        body: project.name,
        tone: "green",
      });
      props.onAdded(project.id);
    } catch (problem) {
      error.set(projectFailure(problem).text);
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
    <Modal
      title={uiText("apGitProjectTitle")}
      width={dialogWidth.md}
      phone={props.phone}
      overPhoneNavigation
      modalFocus
      dismissible={!busy()}
      onClose={props.onClose}
    >
      <SmoothScroll style={grow} scrollbar={false}>
        <View style={{ padding: space[16], gap: space[12] }}>
          <FormField
            label={uiText("apGitRepoAddress")}
            hint={uiText("apGitRepoAddressHint")}
            error={urlField.error()}
          >
            <Field
              label={uiText("apGitRepoAddress")}
              placeholder={uiText("apGitRepoAddressPlaceholder")}
              value={url()}
              autoFocus={!props.phone}
              invalid={(urlField.error() ?? "") !== ""}
              onBlur={urlField.reveal}
              onChange={onUrlChange}
              onSubmit={() => void submit()}
              style={fieldStyle()}
            />
          </FormField>

          <If when={duplicate()}>
            {(existing) => (
              <Callout
                tone="warning"
                title={uiText("apGitDuplicateTitle", {
                  name: existing().name,
                })}
                description={uiText("apGitDuplicateHint")}
                actions={
                  <Button
                    label={uiText("apGitOpenExisting")}
                    tone="plain"
                    size={props.phone ? control.touch : control.sm}
                    onPress={() => {
                      props.onAdded(existing().id);
                    }}
                  />
                }
              />
            )}
          </If>

          <FormField label={uiText("projectName")}>
            <Field
              label={uiText("projectName")}
              placeholder={uiText("apNamePlaceholder")}
              value={name()}
              onChange={(value) => {
                nameTouched.set(true);
                name.set(value);
              }}
              onSubmit={() => void submit()}
              style={fieldStyle()}
            />
          </FormField>

          <Disclosure.Root>
            <Disclosure.Trigger label={uiText("apGitMoreOptions")} />
            <Disclosure.Content
              style={{ paddingTop: space[8], gap: space[12] }}
            >
              <FormField label={uiText("apGitDefaultBranch")}>
                <Field
                  label={uiText("apGitDefaultBranch")}
                  placeholder={uiText("apGitDefaultBranchPlaceholder")}
                  value={defaultBranch()}
                  onChange={defaultBranch.set}
                  onSubmit={() => void submit()}
                  style={fieldStyle()}
                />
              </FormField>

              <Each of={extras()} key={(item) => item.id}>
                {(item) => (
                  <View style={{ gap: space[8] }}>
                    <View
                      style={{ ...row, alignItems: "center", gap: space[8] }}
                    >
                      <Field
                        label={uiText("apGitRepoAddress")}
                        placeholder={uiText("apGitRepoAddressPlaceholder")}
                        value={item().url}
                        onChange={(value) => {
                          updateExtra(item().id, { url: value });
                        }}
                        style={{ ...fieldStyle(), flex: 1, minWidth: 0 }}
                      />
                      <Button
                        label={uiText("gitRemoveRepo")}
                        icon="close"
                        iconOnly
                        tone="ghost"
                        size={props.phone ? control.touch : control.md}
                        onPress={() => {
                          removeExtra(item().id);
                        }}
                      />
                    </View>
                    <Field
                      label={uiText("apGitDefaultBranch")}
                      placeholder={uiText("apGitDefaultBranchPlaceholder")}
                      value={item().branch}
                      onChange={(value) => {
                        updateExtra(item().id, { branch: value });
                      }}
                      style={fieldStyle()}
                    />
                  </View>
                )}
              </Each>

              <View style={{ ...row }}>
                <Button
                  label={uiText("gitAddRepo")}
                  icon="plus"
                  tone="ghost"
                  size={props.phone ? control.touch : control.sm}
                  onPress={addExtra}
                />
              </View>
            </Disclosure.Content>
          </Disclosure.Root>

          <If when={error()}>
            {(why) => (
              <View role="alert" accessibilityLiveRegion="assertive">
                <Label variant="small" tone="red">
                  {why()}
                </Label>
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
            <Button
              label={uiText("cancel")}
              exit
              tone="ghost"
              size={props.phone ? control.touch : control.md}
              disabled={busy()}
              onPress={props.onClose}
            />
            <Button
              label={uiText("apCreateButton")}
              tone="primary"
              size={props.phone ? control.touch : control.md}
              busy={busy()}
              disabled={busy()}
              onPress={() => void submit()}
            />
          </View>
        </View>
      </SmoothScroll>
    </Modal>
  );
}
