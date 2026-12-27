import type {
  ProjectRepoView,
  ProjectDirectoryView,
  ProjectResults,
  ProjectView,
} from "@yuki/client-contracts";
import {
  type ViewRef,
  cleanup,
  computed,
  effect,
  signal,
  untracked,
  View,
  type JSX,
} from "nsh";

import { EmptyState } from "../../components/empty-state";
import { shownWhile } from "../../ui/pending";
import { Spinner } from "../../ui/spinner";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  Badge,
  Callout,
  FormField,
  Button,
  colors,
  dialogWidth,
  Field,
  focusRing,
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
} from "../../ui";
import { bindListKeys, createRovingFocus } from "../../ui/behaviors";
import { useHostChoices } from "../hosts/host-choices";
import { projectFailure, type ProjectFailure } from "./project-failure";

/** Scrollable remote branch list cap in the default-branch dialog (multiple of 4). */
const branchListMaxHeight = 224;

function isValidBranchDraft(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return true;
  }
  return !trimmed.startsWith("-") && !/[\s\r\n\0]/u.test(trimmed);
}

/** Filter remote branch names with exact > prefix > substring priority, keeping remote default first on ties. */
export function filterRemoteBranches(
  branches: readonly string[],
  query: string,
  defaultBranch: string | null,
): string[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return [...branches];
  }
  const scored: { name: string; rank: number }[] = [];
  for (const name of branches) {
    const lower = name.toLowerCase();
    if (lower === needle) {
      scored.push({ name, rank: 0 });
    } else if (lower.startsWith(needle)) {
      scored.push({ name, rank: 1 });
    } else if (lower.includes(needle)) {
      scored.push({ name, rank: 2 });
    }
  }
  scored.sort((a, b) => {
    if (a.rank !== b.rank) {
      return a.rank - b.rank;
    }
    if (defaultBranch !== null) {
      if (a.name === defaultBranch && b.name !== defaultBranch) {
        return -1;
      }
      if (b.name === defaultBranch && a.name !== defaultBranch) {
        return 1;
      }
    }
    return a.name.localeCompare(b.name);
  });
  return scored.map((one) => one.name);
}

/**
 * Configure a Git project repository's default branch with read-only remote branch discovery,
 * real-time search/filtering, manual branch entry, and clear-to-follow-default fallback.
 */
export function GitBranchDialog(props: {
  project: ProjectView;
  repo: ProjectRepoView | ProjectDirectoryView;
  phone: boolean;
  onSaved: () => void;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const choices = useHostChoices();

  const directory = "display" in props.repo ? props.repo : undefined;
  const initialBranch = props.repo.defaultBranch ?? "";
  const draft = signal(initialBranch);
  // Start with the full list visible when opened with an existing branch, and filter as soon as the user edits.
  const filterActive = signal(false);
  const composing = signal(false);
  const highlighted = signal<string | undefined>();

  const canListRemote = (): boolean =>
    !directory && host.can("projects.listRemoteBranches");
  const loading = signal(false);
  const loaded = signal(false);
  const branches = signal<string[]>([]);
  const remoteDefault = signal<string | null>(null);
  const sourceMachineId = signal<string | undefined>();
  const fetchFailure = signal<ProjectFailure | undefined>();
  const fetchProblem = signal<unknown>();

  const saving = signal(false);
  const saveError = signal<string | undefined>();
  const showSpinner = shownWhile(() => loading());

  let alive = true;
  let requestSeq = 0;
  let focusTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    alive = false;
    clearTimeout(focusTimer);
  });

  const filterQuery = (): string => (filterActive() ? draft().trim() : "");
  const filteredBranches = computed(() =>
    filterRemoteBranches(branches(), filterQuery(), remoteDefault()),
  );

  const validationError = (): string | undefined =>
    isValidBranchDraft(draft()) ? undefined : uiText("gitInvalidBranch");
  const fieldError = (): string | undefined => validationError() ?? saveError();
  const valid = (): boolean => validationError() === undefined;

  const sourceMachineName = (): string | undefined => {
    const id = sourceMachineId();
    if (id === undefined || id === "") {
      return undefined;
    }
    return (
      choices().find((one) => one.machineId === id)?.name ??
      host.names.machine?.(id) ??
      id
    );
  };

  const hintText = (): string => {
    if (directory) {
      return uiText("gitDirectoryBranchHint");
    }
    const def = remoteDefault();
    return def !== null && def !== ""
      ? uiText("gitBranchFollowKnownDefaultHint", { branch: def })
      : uiText("gitBranchFollowDefaultHint");
  };

  const listHeading = (): string => {
    const total = branches().length;
    const shown = filteredBranches().length;
    if (!loaded() || total === 0) {
      return uiText("gitRemoteBranchesHeading");
    }
    if (filterQuery() !== "" && shown !== total) {
      return uiText("gitRemoteBranchesFilteredCount", { shown, total });
    }
    return uiText("gitRemoteBranchesCount", { count: total });
  };

  async function fetchBranches(): Promise<void> {
    if (!canListRemote()) {
      return;
    }
    const seq = ++requestSeq;
    loading.set(true);
    fetchFailure.set(undefined);
    fetchProblem.set(undefined);
    try {
      const res = await host.call<ProjectResults["listRemoteBranches"]>(
        "projects",
        "listRemoteBranches",
        {
          projectId: props.project.id,
          repoId: props.repo.id,
        },
      );
      if (!alive || seq !== requestSeq) {
        return;
      }
      branches.set(res.branches);
      remoteDefault.set(res.defaultBranch);
      sourceMachineId.set(res.machineId);
      loaded.set(true);
    } catch (problem) {
      if (!alive || seq !== requestSeq) {
        return;
      }
      fetchFailure.set(projectFailure(problem));
      fetchProblem.set(problem);
    } finally {
      if (alive && seq === requestSeq) {
        loading.set(false);
      }
    }
  }

  // Trigger read-only remote branch discovery automatically on open when supported by the host.
  effect(() => {
    if (!canListRemote()) {
      return;
    }
    untracked(() => {
      void fetchBranches();
    });
  });

  function pickBranch(name: string): void {
    draft.set(name);
    filterActive.set(false);
    highlighted.set(undefined);
    saveError.set(undefined);
  }

  function clearBranch(): void {
    draft.set("");
    filterActive.set(false);
    highlighted.set(undefined);
    saveError.set(undefined);
  }

  async function save(): Promise<void> {
    if (saving() || !valid()) {
      return;
    }
    saving.set(true);
    saveError.set(undefined);
    try {
      const defaultBranch = draft().trim() || null;
      if (directory) {
        await host.call("projects", "setDirectoryDefaultBranch", {
          projectId: props.project.id,
          directoryId: directory.id,
          defaultBranch,
        });
      } else {
        await host.call("projects", "updateRepo", {
          projectId: props.project.id,
          repoId: props.repo.id,
          defaultBranch,
        });
      }
      if (alive) {
        props.onSaved();
      }
    } catch (problem) {
      if (alive) {
        saveError.set(projectFailure(problem).text);
      }
    } finally {
      if (alive) {
        saving.set(false);
      }
    }
  }

  // Keep keyboard highlight valid when the filtered list changes.
  effect(() => {
    const active = highlighted();
    if (active !== undefined && !filteredBranches().includes(active)) {
      highlighted.set(undefined);
    }
  });

  const rows = new Map<string, ViewRef>();
  const roving = createRovingFocus({
    orientation: "vertical",
    loop: false,
    moveFocus: false,
    activeId: () => highlighted(),
    items: () => filteredBranches().map((name) => ({ id: name })),
    onFocusChange: (id) => {
      highlighted.set(id);
    },
  });
  const attachRow = (name: string, node: ViewRef | null): void => {
    roving.register(name, node);
    if (node) {
      rows.set(name, node);
    } else {
      rows.delete(name);
    }
  };
  const activeRow = (): ViewRef | null => {
    const current = highlighted();
    return current !== undefined && current !== ""
      ? (rows.get(current) ?? null)
      : null;
  };

  // The field keeps the caret and types the branch's name, so no row is highlighted until the
  // arrows pick one; with rows shown they move the list as app shortcuts.
  bindListKeys(roving, {
    active: () => !composing() && filteredBranches().length > 0,
    highlighted,
  });

  function handleFieldSubmit(): void {
    const active = highlighted();
    if (
      active !== undefined &&
      filteredBranches().includes(active) &&
      draft().trim() !== active
    ) {
      pickBranch(active);
      return;
    }
    void save();
  }

  const branchField = (): JSX.Element => (
    <FormField
      label={uiText("apGitDefaultBranch")}
      hint={hintText()}
      error={fieldError()}
    >
      <View style={{ position: "relative", minWidth: 0 }}>
        <Field
          label={uiText("apGitDefaultBranch")}
          placeholder={uiText(
            directory
              ? "apGitDefaultBranchPlaceholder"
              : "gitBranchInputPlaceholder",
          )}
          value={draft()}
          invalid={fieldError() !== undefined}
          accessibilityActiveDescendant={activeRow()}
          onCompositionChange={(event) => {
            composing.set(event.composing);
          }}
          onBlur={() => {
            composing.set(false);
          }}
          onChange={(value) => {
            draft.set(value);
            filterActive.set(true);
            highlighted.set(undefined);
            saveError.set(undefined);
          }}
          onSubmit={handleFieldSubmit}
          inputRef={(node) => {
            if (props.phone) {
              return;
            }
            clearTimeout(focusTimer);
            focusTimer = setTimeout(() => {
              if (!alive) {
                return;
              }
              node.focus();
              if (initialBranch.length > 0) {
                node.setSelection(0, initialBranch.length);
              }
            }, 50);
          }}
          style={{
            width: "100%",
            height: props.phone ? control.touch : control.lg,
            paddingLeft: space[12],
            paddingRight: draft().length > 0 ? space[32] : space[12],
            ...textStyle(type("small")),
            borderColor: (fieldError() ?? "") !== "" ? c().red : c().strong,
          }}
        />
        <If when={draft().length > 0}>
          <View
            style={{
              position: "absolute",
              right: space[4],
              top: 0,
              bottom: 0,
              justifyContent: "center",
            }}
          >
            <Button
              label={uiText("gitBranchClearToDefault")}
              tooltip={uiText("gitBranchClearToDefault")}
              exit
              icon="close"
              iconOnly
              tone="ghost"
              size={control.sm}
              iconSize={icon.sm}
              disabled={saving()}
              onPress={clearBranch}
            />
          </View>
        </If>
      </View>
    </FormField>
  );

  const remoteSection = (): JSX.Element => (
    <If when={canListRemote()}>
      <View style={{ gap: space[8] }}>
        <View style={{ ...row, alignItems: "center", gap: space[8] }}>
          <Label variant="caption" tone="muted" style={{ flex: 1 }} lines={1}>
            {listHeading()}
          </Label>
          <If when={sourceMachineName()}>
            {(name) => (
              <Label variant="caption" tone="faint" lines={1}>
                {uiText("gitRemoteBranchesSource", { machine: name() })}
              </Label>
            )}
          </If>
          <Button
            label={uiText("gitRemoteBranchesRefresh")}
            tooltip={uiText("gitRemoteBranchesRefresh")}
            icon="refresh"
            iconOnly
            tone="ghost"
            size={props.phone ? control.touch : control.sm}
            iconSize={icon.sm}
            disabled={loading() || saving()}
            onPress={() => void fetchBranches()}
          />
        </View>

        <If when={branches().length > 0 ? fetchFailure() : undefined}>
          {(failure) => (
            <Callout
              tone="warning"
              title={uiText("gitRemoteBranchesLoadFailed")}
              description={failure().text}
              actions={
                <Button
                  label={uiText("retry")}
                  icon="refresh"
                  tone="ghost"
                  size={control.sm}
                  disabled={loading() || saving()}
                  onPress={() => void fetchBranches()}
                />
              }
            />
          )}
        </If>

        <If
          when={loading() && !loaded()}
          else={
            <If
              when={fetchFailure() !== undefined && branches().length === 0}
              else={
                <If
                  when={loaded() && branches().length === 0}
                  else={
                    <If
                      when={
                        branches().length > 0 && filteredBranches().length === 0
                      }
                      else={
                        <If when={filteredBranches().length > 0}>
                          <View
                            style={{
                              borderWidth: border.hair,
                              borderColor: c().border,
                              borderRadius: radius.lg,
                              backgroundColor: c().canvas,
                              overflow: "hidden",
                            }}
                          >
                            <SmoothScroll
                              style={{ maxHeight: branchListMaxHeight }}
                            >
                              <View
                                testID="git-remote-branches-list"
                                role="listbox"
                                accessibilityLabel={uiText(
                                  "gitRemoteBranchesHeading",
                                )}
                                style={{ padding: space[4], gap: space[2] }}
                              >
                                <Each
                                  of={filteredBranches()}
                                  key={(name) => name}
                                >
                                  {(branch) => {
                                    const selected = (): boolean =>
                                      draft().trim() === branch();
                                    const active = (): boolean =>
                                      highlighted() === branch();
                                    return (
                                      <View
                                        ref={(node) => {
                                          attachRow(branch(), node);
                                        }}
                                        role="option"
                                        accessibilityLabel={branch()}
                                        accessibilityState={{
                                          selected: selected(),
                                        }}
                                        onPress={() => {
                                          pickBranch(branch());
                                        }}
                                        hoverStyle={{
                                          backgroundColor: c().selectedSoft,
                                        }}
                                        focusVisibleStyle={focusRing(
                                          c(),
                                          "inset",
                                        )}
                                        style={{
                                          ...row,
                                          alignItems: "center",
                                          minHeight: props.phone
                                            ? control.touch
                                            : control.lg,
                                          paddingHorizontal: space[8],
                                          gap: space[8],
                                          borderRadius: radius.md,
                                          backgroundColor: active()
                                            ? c().selected
                                            : undefined,
                                          cursor: "pointer",
                                        }}
                                      >
                                        <Icon
                                          name="gitBranch"
                                          size={icon.sm}
                                          tone={selected() ? "ink" : "muted"}
                                        />
                                        <Label
                                          variant="small"
                                          mono
                                          weight={
                                            selected()
                                              ? weight.medium
                                              : weight.regular
                                          }
                                          lines={1}
                                          style={{ flex: 1, minWidth: 0 }}
                                        >
                                          {branch()}
                                        </Label>
                                        <If when={remoteDefault() === branch()}>
                                          <Badge
                                            label={uiText(
                                              "gitRemoteBranchDefaultBadge",
                                            )}
                                          />
                                        </If>
                                        <If when={selected()}>
                                          <Icon
                                            name="check"
                                            size={icon.sm}
                                            tone="ink"
                                          />
                                        </If>
                                      </View>
                                    );
                                  }}
                                </Each>
                              </View>
                            </SmoothScroll>
                          </View>
                        </If>
                      }
                    >
                      <EmptyState
                        size="card"
                        status="empty"
                        announce
                        loading={null}
                        error={null}
                        empty={{
                          title: uiText("gitRemoteBranchesNoMatchTitle"),
                          description: uiText(
                            "gitRemoteBranchesNoMatchDescription",
                          ),
                        }}
                      />
                    </If>
                  }
                >
                  <EmptyState
                    size="card"
                    status="empty"
                    loading={null}
                    error={null}
                    empty={{
                      title: uiText("gitRemoteBranchesEmptyTitle"),
                      description: uiText("gitRemoteBranchesEmptyDescription"),
                    }}
                  />
                </If>
              }
            >
              <EmptyState
                size="card"
                status="error"
                loading={null}
                error={{
                  title: uiText("gitRemoteBranchesLoadFailed"),
                  description: fetchFailure()!.text,
                  retry: () => void fetchBranches(),
                  retrying: loading(),
                  problem: fetchProblem(),
                }}
                empty={{ title: uiText("gitRemoteBranchesEmptyTitle") }}
              />
            </If>
          }
        >
          <View
            role="progressbar"
            accessibilityLabel={uiText("gitRemoteBranchesLoading")}
            style={{
              ...row,
              alignItems: "center",
              gap: space[8],
              padding: space[12],
              borderWidth: border.hair,
              borderColor: c().border,
              borderRadius: radius.lg,
              backgroundColor: c().surface,
            }}
          >
            <If when={showSpinner()}>
              <Spinner size={icon.sm} tone="muted" />
            </If>
            <Label variant="small" tone="muted">
              {uiText("gitRemoteBranchesLoading")}
            </Label>
          </View>
        </If>
      </View>
    </If>
  );

  return (
    <Modal
      title={uiText("gitEditBranch")}
      subtitle={
        "canonicalKey" in props.repo
          ? props.repo.canonicalKey
          : props.repo.display
      }
      width={dialogWidth.md}
      phone={props.phone}
      sheet={props.phone}
      plainSheetHeader={props.phone}
      overPhoneNavigation
      modalFocus
      dismissible={!saving()}
      onClose={props.onClose}
    >
      <If
        when={props.phone}
        else={
          <View style={{ padding: space[16], gap: space[16] }}>
            {branchField()}
            {remoteSection()}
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
                size={control.md}
                disabled={saving()}
                onPress={props.onClose}
              />
              <Button
                label={uiText("gitSaveBranch")}
                tone="primary"
                size={control.md}
                disabled={!valid()}
                busy={saving()}
                onPress={() => void save()}
              />
            </View>
          </View>
        }
      >
        <View style={{ padding: space[16], gap: space[12] }}>
          {branchField()}
          {remoteSection()}
        </View>
        <View style={{ padding: space[16], paddingTop: 0, gap: space[8] }}>
          <Button
            label={uiText("gitSaveBranch")}
            tone="primary"
            size={control.touch}
            disabled={!valid()}
            busy={saving()}
            onPress={() => void save()}
          />
          <Button
            label={uiText("cancel")}
            exit
            tone="ghost"
            size={control.touch}
            disabled={saving()}
            onPress={props.onClose}
          />
        </View>
      </If>
    </Modal>
  );
}
