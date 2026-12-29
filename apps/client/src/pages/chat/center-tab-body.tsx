/**
 * Mounts all open central workspace tabs (files/diffs, terminals, and task temporary sessions)
 * and toggles visibility with `display` so switching tabs preserves scroll position, unsaved
 * file edits, terminal output buffer, and composer drafts.
 */
import { grow } from "../../ui";
import type { WorkspaceTarget } from "@yuki/client-contracts";
import { type JSX, View } from "nsh";

import { CenterArtifactTabView } from "./center-artifact-tab";
import { CenterBrowserTabView } from "./center-browser-tab";
import { CenterChangesTabView } from "./center-changes-tab";
import { CenterFileTabView } from "./center-file-tab";
import { CenterSubagentTabView } from "./center-subagent-tab";
import { CenterTerminalTabView } from "./center-terminal-tab";
import type {
  CenterArtifactTab,
  CenterBrowserTab,
  CenterSessionTab,
  CenterSubagentTab,
  CenterSwarmWorkerTab,
  CenterTabsController,
} from "./center-tabs-state";
import type { OpenReference } from "./workspace-links";

export function CenterTabBody(props: {
  controller: CenterTabsController;
  renderSession?: (tab: CenterSessionTab, active: () => boolean) => JSX.Element;
  renderSwarmWorker?: (
    tab: CenterSwarmWorkerTab,
    active: () => boolean,
  ) => JSX.Element;
  onOpenFile?: () => OpenReference | undefined;
  onOpenFileInCenter?: () => OpenReference | undefined;
  conversationId?: string | undefined;
  taskId?: string | undefined;
  workspaceTarget?: () => WorkspaceTarget | undefined;
  onArtifactDraftPrompt?: (text: string) => void;
}): JSX.Element {
  return (
    <Each of={props.controller.tabs()} key={(tab) => tab.id}>
      {(tab) => {
        const active = (): boolean => props.controller.activeId() === tab().id;
        return (
          <View
            style={{
              ...grow,
              minHeight: 0,
              display: active() ? undefined : "none",
            }}
          >
            <If when={tab().kind === "file"}>
              {() => (
                <CenterFileTabView
                  tab={
                    tab() as Extract<ReturnType<typeof tab>, { kind: "file" }>
                  }
                  controller={props.controller}
                  active={active}
                />
              )}
            </If>
            <If when={tab().kind === "changes"}>
              {() => (
                <CenterChangesTabView
                  tab={
                    tab() as Extract<
                      ReturnType<typeof tab>,
                      { kind: "changes" }
                    >
                  }
                  controller={props.controller}
                  active={active}
                />
              )}
            </If>
            <If when={tab().kind === "terminal"}>
              {() => {
                const current = tab() as Extract<
                  ReturnType<typeof tab>,
                  { kind: "terminal" }
                >;
                return (
                  <CenterTerminalTabView
                    tab={current}
                    controller={props.controller}
                    active={active}
                  />
                );
              }}
            </If>
            <If when={tab().kind === "browser"}>
              {() => (
                <CenterBrowserTabView
                  tab={tab() as CenterBrowserTab}
                  controller={props.controller}
                  active={active}
                />
              )}
            </If>
            <If when={tab().kind === "session" && Boolean(props.renderSession)}>
              {() => props.renderSession!(tab() as CenterSessionTab, active)}
            </If>
            <If
              when={
                tab().kind === "swarmWorker" && Boolean(props.renderSwarmWorker)
              }
            >
              {() => {
                const current = tab();
                if (
                  current.kind !== "swarmWorker" ||
                  !props.renderSwarmWorker
                ) {
                  return null;
                }
                return props.renderSwarmWorker(current, active);
              }}
            </If>
            <If when={tab().kind === "subagent"}>
              {() => (
                <CenterSubagentTabView
                  tab={tab() as CenterSubagentTab}
                  controller={props.controller}
                  active={active}
                  onOpenFile={props.onOpenFile}
                  onOpenFileInCenter={props.onOpenFileInCenter}
                />
              )}
            </If>
            <If when={tab().kind === "artifact"}>
              {() => (
                <CenterArtifactTabView
                  tab={tab() as CenterArtifactTab}
                  controller={props.controller}
                  active={active}
                  conversationId={props.conversationId}
                  taskId={props.taskId}
                  workspaceTarget={props.workspaceTarget?.()}
                  onDraftPrompt={props.onArtifactDraftPrompt}
                />
              )}
            </If>
          </View>
        );
      }}
    </Each>
  );
}
