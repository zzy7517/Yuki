import type { ProjectView, ProjectDirectoryView } from "@yuki/client-contracts";
import { signal, View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import { hasProjectChats } from "../../services/project-chats";
import { useHost } from "../../services/host";
import {
  ConfirmDialog,
  Selectable,
  ActionMenu,
  ActionItem,
  Label,
  Icon,
  Button,
  Modal,
  dialogWidth,
  grow,
  row,
  control,
  space,
  icon,
} from "../../ui";
import { GitBranchDialog } from "./git-branch-dialog";
import { FolderBrowser } from "./add/folder-browser";
import { projectFailure } from "./project-failure";
import type { createDirectoryChoice } from "./directory-choice";

export function projectLocation(project: ProjectView): string {
  const count = project.directories?.length;
  if (count === 0) {
    return uiText("noProjectDirectories");
  }
  return count !== undefined && Boolean(count) && count > 1
    ? `${uiText("directoryCount", { count })} · ${project.display}`
    : project.display;
}

export function DirectoryPicker(props: {
  choice: ReturnType<typeof createDirectoryChoice>;
  phone: boolean;
}): JSX.Element {
  const choice = props.choice;
  const summary = (): string =>
    choice
      .ids()
      .map((id) => {
        const directory = choice.options().find((d) => d.id === id);
        return choice
          .options()
          .some((d) => d.id !== id && d.name === directory?.name)
          ? directory?.display
          : directory?.name;
      })
      .join(" → ");
  return (
    <If
      when={choice.options().length > 0}
      else={
        <Label variant="small" tone="warning" style={grow}>
          {uiText("needProjectDirectory")}
        </Label>
      }
    >
      <ActionMenu
        sheetTitle={uiText("workingDirectories")}
        label={uiText("workingDirectories")}
        value={choice.valid() ? summary() : uiText("pickDirectory")}
        truncateValue
        popupWidth={dialogWidth.sm}
        triggerStyle={{
          ...grow,
          height: props.phone ? control.touch : control.lg,
          minWidth: 0,
        }}
      >
        <Each of={choice.options()} key={(d) => d.id}>
          {(d) => {
            const position = (): number => choice.ids().indexOf(d().id);
            return (
              <ActionItem
                label={d().display}
                multiple
                checked={position() >= 0}
                detail={
                  position() === 0
                    ? uiText("startDirectory")
                    : position() > 0
                      ? String(position() + 1)
                      : ""
                }
                onSelect={() => {
                  choice.toggle(d().id);
                }}
              />
            );
          }}
        </Each>
      </ActionMenu>
    </If>
  );
}

export function ProjectDirectories(props: {
  project: ProjectView;
  phone: boolean;
}): JSX.Element {
  const host = useHost();
  const dirs = (): ProjectDirectoryView[] => props.project.directories ?? [];
  const editingBranch = signal<ProjectDirectoryView | undefined>();
  const removing = signal<ProjectDirectoryView | undefined>();
  const browsing = signal(false);
  const busy = signal(false);
  const error = signal<string | undefined>();
  function close(): void {
    removing.set(undefined);
    browsing.set(false);
    error.set(undefined);
  }
  async function change(
    action:
      | "setPrimaryDirectory"
      | "addDirectory"
      | "removeDirectory"
      | "reorderDirectories",
    input:
      | { directoryId: string }
      | { path: string }
      | { directoryIds: string[] },
  ): Promise<void> {
    if (busy()) {
      return;
    }
    busy.set(true);
    error.set(undefined);
    try {
      await host.call("projects", action, {
        projectId: props.project.id,
        ...input,
      });
      close();
    } catch (problem) {
      error.set(projectFailure(problem).text);
    } finally {
      busy.set(false);
    }
  }
  function move(index: number, delta: number): void {
    const ids = dirs().map((d) => d.id);
    const [id] = ids.splice(index, 1);
    if (!id) {
      return;
    }
    ids.splice(index + delta, 0, id);
    void change("reorderDirectories", { directoryIds: ids });
  }
  return (
    <View style={{ gap: space[8], paddingVertical: space[8] }}>
      <If when={dirs().length > 1 && hasProjectChats(host)}>
        <Label variant="small" tone="muted">
          {uiText("projectChatDirectories")}
        </Label>
      </If>
      <If when={!dirs().length}>
        <Label variant="small" tone="muted">
          {uiText("needProjectDirectory")}
        </Label>
      </If>
      <Each of={dirs()} key={(d) => d.id}>
        {(d, index) => (
          <View style={{ ...row, alignItems: "center", gap: space[8] }}>
            <Icon
              name={d().git === true ? "gitBranch" : "folder"}
              size={icon.md}
              tone="muted"
            />
            <View style={{ ...grow, minWidth: 0, gap: space[2] }}>
              <View style={{ ...row, alignItems: "center", gap: space[8] }}>
                <Label variant="small" lines={1} style={{ flexShrink: 1 }}>
                  {d().name}
                </Label>
                <If when={index() === 0}>
                  <Label variant="caption" tone="muted">
                    {uiText("primaryDirectory")}
                  </Label>
                </If>
              </View>
              <Selectable>
                <Label variant="caption" tone="muted" mono lines={1}>
                  {d().display}
                </Label>
              </Selectable>
              <If when={d().defaultBranch}>
                {(branch) => (
                  <Label variant="caption" tone="muted" lines={1}>
                    {uiText("gitRepoDefaultBranch", { branch: branch() })}
                  </Label>
                )}
              </If>
            </View>
            <ActionMenu label={uiText("manageDirectory", { name: d().name })}>
              <If
                when={
                  d().git === true &&
                  !props.project.archived &&
                  props.project.mode !== "git" &&
                  host.can("projects.setDirectoryDefaultBranch")
                }
              >
                <ActionItem
                  label={uiText("gitEditBranch")}
                  onSelect={() => {
                    editingBranch.set(d());
                  }}
                />
              </If>
              <If when={index() > 0}>
                <ActionItem
                  label={uiText("makePrimaryDirectory")}
                  onSelect={() =>
                    void change("setPrimaryDirectory", { directoryId: d().id })
                  }
                />
              </If>
              <If when={index() > 1}>
                <ActionItem
                  label={uiText("directoryMoveUp")}
                  onSelect={() => {
                    move(index(), -1);
                  }}
                />
              </If>
              <If when={index() + 1 < dirs().length}>
                <ActionItem
                  label={uiText("directoryMoveDown")}
                  onSelect={() => {
                    move(index(), 1);
                  }}
                />
              </If>
              <ActionItem
                label={uiText("unlinkDirectory")}
                onSelect={() => {
                  error.set(undefined);
                  removing.set(d());
                }}
              />
            </ActionMenu>
          </View>
        )}
      </Each>
      <If when={editingBranch()}>
        {(target) => (
          <GitBranchDialog
            project={props.project}
            phone={props.phone}
            repo={target()}
            onSaved={() => {
              editingBranch.set(undefined);
            }}
            onClose={() => {
              editingBranch.set(undefined);
            }}
          />
        )}
      </If>
      <If when={error() && !removing()}>
        <Selectable>
          <Label variant="small" tone="red">
            {error()}
          </Label>
        </Selectable>
      </If>
      <Button
        label={uiText("linkDirectory")}
        icon="plus"
        tone="ghost"
        size={props.phone ? control.touch : control.sm}
        disabled={busy()}
        onPress={() => {
          close();
          browsing.set(true);
        }}
      />
      <If when={browsing()}>
        <Modal
          title={uiText("linkDirectory")}
          phone={props.phone}
          sheet={props.phone}
          phonePage={props.phone}
          overPhoneNavigation={props.phone}
          modalFocus
          width={dialogWidth.lg}
          height={props.phone ? "100%" : directoryBrowserHeight}
          onClose={close}
        >
          <FolderBrowser
            machineId={props.project.machineId ?? undefined}
            phone={props.phone}
            confirmLabel={uiText("linkDirectory")}
            chosenNote={() => uiText("linkDirectoryNote")}
            onPick={(folder) => {
              browsing.set(false);
              void change("addDirectory", { path: folder.path });
            }}
            onCancel={close}
          />
        </Modal>
      </If>
      <If when={removing()}>
        {(d) => (
          <ConfirmDialog
            title={uiText("unlinkDirectory")}
            description={uiText("unlinkDirectoryNote", { path: d().display })}
            confirmLabel={uiText("unlinkDirectory")}
            tone="plain"
            phone={props.phone}
            busy={busy()}
            error={error()}
            onConfirm={() =>
              void change("removeDirectory", { directoryId: d().id })
            }
            onClose={close}
          />
        )}
      </If>
    </View>
  );
}
const directoryBrowserHeight = 500;
