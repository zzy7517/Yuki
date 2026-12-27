/**
 * A file or Git diff opened inside the central tab strip.
 *
 * Uses `createWorkspaceState` directly so it shares the exact same in-memory draft store,
 * scroll-place cache, external-modification conflict protection, split/unified diff viewer,
 * and task diff line annotations as the right-side `WorkspacePanel`.
 */
import { Button, colors, grow, Label, row, control, space } from "../../ui";
import { cleanup, effect, lifecycle, untracked, View, type JSX } from "nsh";

import { EmptyState } from "../../components/empty-state";

import { uiText } from "../../i18n";
import {
  joinDisplayPath,
  type CenterFileTab,
  type CenterTabsController,
} from "./center-tabs-state";
import { WorkspaceAnnotationBox } from "./workspace-annotation-box";
import { DiffCounts, WorkspaceDiff } from "./workspace-diff";
import { WorkspaceEditor } from "./workspace-editor";
import { FailureLine, failedWords, readingWords } from "./workspace-failure";
import { openedFailure, opensOnDiff } from "./workspace-policy";
import {
  createWorkspaceState,
  workspaceActivitySignature,
  workspaceMutationSignal,
  workspaceTargetKey,
} from "./workspace-state";
import { useHost } from "../../services/host";

export function CenterFileTabView(props: {
  tab: CenterFileTab;
  controller: CenterTabsController;
  active: () => boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const state = createWorkspaceState(props.tab.target, [], {
    stayInEditorOnSave: true,
    skipInitialRead: true,
    initialRootPath: props.tab.rootPath,
    history: props.controller.record.codeHistory,
    openLocation: ({ path, line, column, editing }) => {
      props.controller.openFile(
        {
          target: props.tab.target,
          rootPath: resolvedRoot(),
          mode: "file",
          path,
          line,
          column,
          editing,
        },
        "editor",
      );
    },
  });

  // If no status snapshot was cached yet (e.g. opened directly from a chat file link),
  // read status now. When `rootPath` is also absent, wait for `state.status()` before opening
  // so `resolvedPath()` and the draft scope key cannot drift and orphan unsaved edits.
  const needsInitialStatus = !state.status();
  const waitStatusBeforeOpen =
    needsInitialStatus &&
    (props.tab.rootPath === undefined || props.tab.rootPath === "");
  const initialRead = needsInitialStatus ? state.read() : undefined;
  let initialReadDone = !waitStatusBeforeOpen;
  let alive = true;
  let lastJumpSeq = 0;

  cleanup(() => {
    alive = false;
  });

  // Propagate resolved checkout root back to the tab controller for full-path & terminal labels.
  effect(() => {
    const resolved = state.activeStatus()?.path ?? state.status()?.path;
    if (resolved !== undefined && resolved !== "") {
      props.controller.rememberRootPath(props.tab.target, resolved);
    }
  });

  function openRequested(tab: CenterFileTab): void {
    const opened = state.opened();
    // Toolbar actions may have changed the mode since the tab was opened.
    if (!state.openedFailure() && opened && tab.line === undefined) {
      if (
        tab.mode === "diff" &&
        opened.mode === "diff" &&
        opened.committed === tab.committed &&
        opened.from === (tab.from ?? null)
      ) {
        return;
      }
      if (tab.mode === "file" && opened.mode === "edit") {
        return;
      }
    }
    if (tab.mode === "diff") {
      void state.showDiff(tab.path, tab.from ?? null, tab.committed);
      return;
    }
    // Preserve any existing unsaved draft; preview when opened on a cited line without a draft.
    if (
      tab.column !== undefined &&
      tab.line !== undefined &&
      state.file()?.path === tab.path
    ) {
      state.reveal({
        path: tab.path,
        line: tab.line,
        column: tab.column,
        editing: tab.editing,
      });
      return;
    }
    void state.edit(
      tab.path,
      tab.line,
      tab.line !== undefined && tab.editing !== true,
      tab.column,
    );
  }

  // Initial load and subsequent mode switches / line jumps for the same open file tab.
  // When `statusCache` is warm or `rootPath` is already known, fire the file/diff request
  // immediately without blocking on `taskWorkspace.status`.
  effect(() => {
    const seq = props.tab.jumpSeq;
    if (seq === lastJumpSeq) {
      return;
    }
    lastJumpSeq = seq;
    const current = props.tab;
    if (!initialReadDone && initialRead) {
      void initialRead.then(() => {
        initialReadDone = true;
        if (!alive || props.tab.jumpSeq !== seq) {
          return;
        }
        untracked(() => {
          openRequested(props.tab);
        });
      });
      return;
    }
    untracked(() => {
      openRequested(current);
    });
  });

  // Register dirty & discard hooks with the central tabs controller.
  props.controller.hooks.rememberLocation.set(
    props.tab.id,
    state.rememberLocation,
  );
  props.controller.hooks.refreshFile.set(
    props.tab.id,
    () => void state.refresh({ includeFiles: false }),
  );
  props.controller.hooks.isFileDirty.set(
    props.tab.id,
    () => state.dirty() || state.drafts().includes(props.tab.path),
  );
  props.controller.hooks.discardFileDraft.set(props.tab.id, () => {
    state.discardDraft(props.tab.path);
  });
  cleanup(() => {
    props.controller.hooks.refreshFile.delete(props.tab.id);
    props.controller.hooks.rememberLocation.delete(props.tab.id);
    props.controller.hooks.isFileDirty.delete(props.tab.id);
    props.controller.hooks.discardFileDraft.delete(props.tab.id);
  });

  // Auto-refresh this file/diff tab on foreground return, reconnect, agent completion, or workspace
  // mutation (skipped while unsaved local edits exist so drafts are never disturbed; background
  // updates mark the tab stale and refresh as soon as the user switches back to it).
  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let staleWhileInactive = false;
  const cancelAuto = (): void => {
    if (autoTimer !== undefined) {
      clearTimeout(autoTimer);
      autoTimer = undefined;
    }
  };
  cleanup(cancelAuto);
  const scheduleRefresh = (immediate = false): void => {
    if (
      !alive ||
      host.state().status !== "open" ||
      state.dirty() ||
      state.saving()
    ) {
      return;
    }
    staleWhileInactive = false;
    cancelAuto();
    const run = (): void => {
      autoTimer = undefined;
      if (
        !alive ||
        host.state().status !== "open" ||
        state.dirty() ||
        state.saving()
      ) {
        return;
      }
      void state.refresh({ includeFiles: false });
    };
    if (immediate) {
      run();
    } else {
      autoTimer = setTimeout(run, 200);
    }
  };
  const markOrRefresh = (immediate = false): void => {
    if (props.active()) {
      scheduleRefresh(immediate);
    } else {
      staleWhileInactive = true;
    }
  };

  effect(() => {
    if (props.active() && staleWhileInactive) {
      untracked(() => {
        scheduleRefresh(true);
      });
    }
  });

  let wasActive = untracked(lifecycle) === "active";
  effect(() => {
    const now = lifecycle() === "active";
    if (now && !wasActive) {
      untracked(() => {
        markOrRefresh();
      });
    }
    wasActive = now;
  });

  let wasOpen = untracked(() => host.state().status === "open");
  effect(() => {
    const nowOpen = host.state().status === "open";
    if (nowOpen && !wasOpen) {
      untracked(() => {
        markOrRefresh();
      });
    }
    wasOpen = nowOpen;
  });

  const targetKey = workspaceTargetKey(props.tab.target);
  const mutationSig = workspaceMutationSignal(host);
  let lastMutationSeq = untracked(mutationSig).seq;
  effect(() => {
    const event = mutationSig();
    if (event.seq === lastMutationSeq) {
      return;
    }
    lastMutationSeq = event.seq;
    if (event.source === state.instanceId || event.targetKey !== targetKey) {
      return;
    }
    if (!state.dirty() && !state.saving()) {
      untracked(() => {
        scheduleRefresh(true);
      });
    }
  });

  let lastActivity: string | undefined;
  effect(() => {
    const sig = workspaceActivitySignature(host, props.tab.target);
    if (lastActivity === undefined) {
      lastActivity = sig;
      return;
    }
    if (sig === lastActivity) {
      return;
    }
    lastActivity = sig;
    untracked(() => {
      markOrRefresh();
    });
  });

  const resolvedRoot = (): string | undefined =>
    state.activeStatus()?.path ?? state.status()?.path ?? props.tab.rootPath;
  const isDiff = (): boolean => state.opened()?.mode === "diff";
  const inPreview = (): boolean => state.opened()?.mode === "preview";
  const hasChange = (): boolean =>
    Boolean(props.tab.committed) ||
    opensOnDiff(state.activeStatus() ?? state.status(), props.tab.path);
  const displayPath = (): string => {
    const at = state.opened();
    const base = joinDisplayPath(resolvedRoot(), props.tab.path);
    return at?.from !== undefined && at?.from !== null && at?.from !== ""
      ? `${at.from} → ${base}`
      : base;
  };

  return (
    <View
      testID={`center-file-view-${props.tab.path}`}
      style={{ ...grow, minHeight: 0, backgroundColor: c().canvas }}
    >
      <View
        testID="center-file-path"
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[8],
          borderBottomWidth: 1,
          borderColor: c().border,
          flexShrink: 0,
        }}
      >
        <Label
          variant="small"
          mono
          tone="muted"
          lines={1}
          style={{ flex: 1, minWidth: 0 }}
        >
          {displayPath()}
        </Label>
        <If when={isDiff() ? state.diff() : undefined}>
          {(one) => <DiffCounts view={one()} />}
        </If>
        <If when={isDiff()}>
          <Button
            label={uiText("workspaceFilesTab")}
            icon="file"
            tone="ghost"
            size={control.sm}
            onPress={() => void state.edit(props.tab.path, undefined, false)}
          />
        </If>
        <If
          when={
            !isDiff() &&
            hasChange() &&
            (!state.file()?.edit || inPreview() || Boolean(props.tab.committed))
          }
        >
          <Button
            label={uiText("workspaceReview")}
            tone="ghost"
            size={control.sm}
            onPress={() =>
              void state.showDiff(
                props.tab.path,
                props.tab.from ?? null,
                props.tab.committed !== undefined && props.tab.committed !== ""
                  ? (state.activeStatus()?.comparison?.committed?.snapshot ??
                      props.tab.committed)
                  : undefined,
              )
            }
          />
        </If>
      </View>

      <If
        when={isDiff() && ((state.opened()?.committed ?? "") || state.diff())}
      >
        <View
          style={{
            ...row,
            alignItems: "center",
            paddingHorizontal: space[12],
            paddingTop: space[4],
            gap: space[4],
            flexShrink: 0,
          }}
        >
          <Label variant="caption" tone="muted" lines={1} style={{ flex: 1 }}>
            {uiText(
              (state.opened()?.committed ?? "") !== ""
                ? "workspaceBranchChanges"
                : "workspaceWorking",
            ) +
              ((state.opened()?.committed ?? "") !== ""
                ? " · " +
                  (state.activeStatus()?.comparison?.target ??
                    state.status()?.comparison?.target ??
                    "")
                : "")}
          </Label>
        </View>
      </If>

      <If
        when={
          state.diff() === undefined &&
          state.file() === undefined &&
          state.openedFailure() === undefined
        }
      >
        <EmptyState
          size="page"
          status="loading"
          loading={readingWords()}
          error={null}
          empty={{ title: failedWords() }}
        />
      </If>
      <If when={state.openedFailure() !== undefined}>
        <FailureLine text={openedFailure(state.openedFailure())} />
      </If>
      <If when={state.diff()}>
        {(one) => (
          <WorkspaceDiff
            view={one()}
            state={state}
            active={props.active}
            reviewTarget={props.tab.target}
          />
        )}
      </If>
      <If when={isDiff()}>
        <WorkspaceAnnotationBox state={state} />
      </If>
      <Each of={state.file() ? [state.visit()] : []}>
        {() => <WorkspaceEditor state={state} active={props.active} />}
      </Each>
    </View>
  );
}
