/*
 * Taking a worktree away, as the list asked: the user is told what goes — the directory, and the
 * files in it that nothing else has a copy of — and offered a word on each thing a removal refuses
 * without one: work not committed, ignored files the project has no copy of, a directory git cannot
 * read, and the branch.
 *
 * What the host decides is `tasks/cleanup.ts`: this dialog only says which worktrees, and what the
 * user allowed. It reads each worktree from the host's list as the list stands, not from the row the
 * press was made on: the host reads the worktree again before it goes, and a removal that was kept
 * says why here, beside the question that would let it through, rather than closing.
 */
import type {
  WorkspaceCleanupSettings,
  WorkspaceView,
  WorkspacesRemoveResult,
} from "@yuki/client-contracts";
import { signal, View, type JSX } from "nsh";

import { atRiskOf, keptText } from "../../components/workspace-text";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  ConfirmDialog,
  Selectable,
  Label,
  row,
  ToggleSwitch,
  space,
} from "../../ui";

/** How many of the files a removal would lose are named. */
const SAMPLES = 3;

/**
 * A removal goes only with the user's word when the worktree has work not committed — or when git
 * did not say whether it has: the host keeps one it could not read that far, and so does this.
 */
const needsDiscard = (view: WorkspaceView): boolean => {
  const facts = view.facts;
  if (facts === null || facts.state !== "present") {
    return false;
  }
  const changes = facts.changes;
  return (
    changes === null ||
    changes.staged > 0 ||
    changes.unstaged > 0 ||
    changes.untracked > 0
  );
};

/** A directory no task claims that git cannot read: it goes as plain files, everything in it. */
const isDead = (view: WorkspaceView): boolean =>
  view.kind === "leftover" && view.facts?.state === "unreadable";

export function WorkspaceRemoveDialog(props: {
  /** The worktrees picked, by key; none is closed. */
  keys: readonly string[];
  phone?: boolean;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const busy = signal(false);
  const problem = signal<string | undefined>();
  const discard = signal(false);
  const discardIgnored = signal(false);
  const deleteBranches = signal(false);
  const views = (): WorkspaceView[] => {
    const list = host.section<WorkspaceView[]>("workspaces", "list") ?? [];
    return props.keys.flatMap((key) => {
      const found = list.find((view) => view.key === key);
      return found === undefined ? [] : [found];
    });
  };
  const protectedIgnored = (): boolean =>
    host.section<WorkspaceCleanupSettings>("workspaces", "settings")
      ?.keepIgnoredFiles !== false;
  const withWork = (): boolean => views().some((view) => needsDiscard(view));
  const dead = (): boolean => views().some((view) => isDead(view));
  const losing = (): WorkspaceView[] =>
    views().filter((view) => atRiskOf(view));
  const files = (): string[] =>
    [
      ...new Set(
        losing().flatMap((view) => view.facts?.atRisk?.samplePaths ?? []),
      ),
    ].slice(0, SAMPLES);
  const branch = (): boolean => views().some((view) => view.kind === "task");
  async function remove(): Promise<void> {
    if (busy()) {
      return;
    }
    busy.set(true);
    problem.set(undefined);
    const result = await host.action(() =>
      host.call<WorkspacesRemoveResult>("workspaces", "remove", {
        keys: [...props.keys],
        ...(discard() ? { discardChanges: true } : {}),
        ...(discardIgnored() ? { discardIgnoredFiles: true } : {}),
        ...(deleteBranches() ? { deleteBranches: true } : {}),
      }),
    );
    busy.set(false);
    // A call that failed says why in the banner; one that answered says of each what it did.
    if (result === undefined) {
      return;
    }
    const failed = result.rows.find((entry) => entry.outcome === "failed");
    const kept = result.rows.find((entry) => entry.outcome === "kept");
    if (failed !== undefined) {
      problem.set(failed.error ?? uiText("workspacesRemoveFailed"));
      return;
    }
    if (kept !== undefined) {
      problem.set(keptText(kept));
      return;
    }
    props.onClose();
  }
  const toggle = (
    text: string,
    checked: () => boolean,
    set: (value: boolean) => void,
  ): JSX.Element => (
    <View style={{ ...row, gap: space[12] }}>
      <Label variant="small" style={{ flex: 1 }}>
        {text}
      </Label>
      <ToggleSwitch
        label={text}
        checked={checked()}
        disabled={busy()}
        onChange={set}
      />
    </View>
  );
  return (
    <ConfirmDialog
      title={uiText("workspacesRemoveTitle")}
      description={
        props.keys.length === 1
          ? uiText("workspacesRemoveDescription")
          : uiText("workspacesRemoveManyDescription")
      }
      confirmLabel={uiText("workspacesRemove")}
      tone="danger"
      phone={props.phone === true}
      busy={busy()}
      error={problem()}
      onConfirm={() => void remove()}
      onClose={props.onClose}
    >
      <View style={{ gap: space[12], paddingTop: space[8] }}>
        <Each of={views()}>
          {(view) => (
            <Selectable>
              <Label variant="small">{view().machineName}</Label>
              <Label variant="small" tone="mutedInk" mono lines={2}>
                {view().path}
              </Label>
            </Selectable>
          )}
        </Each>
        <If when={withWork() || dead()}>
          {toggle(
            dead()
              ? uiText("workspacesDiscardAll")
              : uiText("workspacesDiscardChanges"),
            discard,
            (value) => {
              discard.set(value);
            },
          )}
          <If when={dead()}>
            <Label variant="small" tone="red">
              {uiText("workspacesDeadHint")}
            </Label>
          </If>
        </If>
        <If when={losing().length > 0}>
          <Selectable>
            <Label variant="small" tone="muted">
              {uiText("workspacesAtRiskHere", { files: files().join(", ") })}
            </Label>
          </Selectable>
          <If when={protectedIgnored()}>
            {toggle(
              uiText("workspacesDiscardIgnored"),
              discardIgnored,
              (value) => {
                discardIgnored.set(value);
              },
            )}
          </If>
        </If>
        <If when={branch()}>
          {toggle(uiText("workspacesDeleteBranch"), deleteBranches, (value) => {
            deleteBranches.set(value);
          })}
        </If>
      </View>
    </ConfirmDialog>
  );
}
