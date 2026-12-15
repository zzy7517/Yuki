import type { JSX } from "nsh";
import type { TaskDetailState } from "./task-detail-state";
import type { Layout } from "../../components";
import { signal, View, windowSize } from "nsh";
import { paneWidth } from "../../app/pane-width";
import {
  Button,
  colors,
  Compact,
  dialogWidth,
  grow,
  Label,
  Modal,
  PaneHandle,
  row,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { WorkspacePanel } from "../chat/workspace-panel";
import { workspaceOf } from "../chat/workspace-policy";
import { StatusSelect } from "./status-select";

/** Keyed by conversation so a different task starts with its own workspace and panel state. */
export function TaskChatLayout(props: {
  id: string;
  state: TaskDetailState;
  layout: Layout;
  docked?: boolean;
  children: (header: () => JSX.Element) => JSX.Element;
}) {
  const state = props.state;
  const host = useHost();
  const c = colors();
  /** Whether the workspace is shown, once the reader has said so with the button in the chat's bar. */
  const workspaceChosen = signal<boolean | undefined>(undefined);
  /**
   * The task's workspace beside its chat: open from the start on a desktop, where there is room
   * for it on the right; on a phone and a tablet it opens by hand, over the chat, as there is
   * not. Never in the chat's own side panel (`docked`), which is that narrow already. A task
   * with no workspace to read (`workspaceOf`) has neither the panel nor its button, until a
   * run makes one.
   */
  const workspaceOpen = () => workspaceChosen() ?? props.layout === "desktop";
  const phone = () => props.layout === "phone";
  /** The task's workspace there is to read, as its page says of it; undefined while there is none. */
  const workspaceToRead = () => {
    const item = state.task();
    return item === undefined ? undefined : workspaceOf(item);
  };
  const workspaceShown = () =>
    workspaceOpen() && !props.docked && workspaceToRead() !== undefined;
  const workspacePanel = () => (
    <Compact>
      <WorkspacePanel
        taskId={props.id}
        projectId={workspaceToRead()?.projectId}
      />
    </Compact>
  );
  const workspace = () => {
    const item = state.task();
    if (!item) return "";
    const project = host.projects().find((p) => p.id === item.projectId);
    return (
      item.workspace.branch ??
      (item.workspace.mode === "worktree"
        ? uiText("draftWorktree")
        : project?.name || project?.path || "")
    );
  };
  const header = () => (
    <View
      testID="task-chat-context"
      style={{
        ...row,
        gap: space[8],
        paddingHorizontal: space[16],
        paddingVertical: space[8],
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
    >
      <If when={state.executor()}>
        {(agent) => <AgentFace id={agent().id} size={icon.md} />}
      </If>
      <Label variant="small" lines={1} style={{ flexShrink: 1 }}>
        {state.executor()?.name}
      </Label>
      <Label
        variant="caption"
        tone="muted"
        lines={1}
        style={{ flex: 1, minWidth: 0 }}
      >
        {workspace()}
      </Label>
      <If when={state.task()}>
        {(item) => (
          <If
            when={item().archivedAt}
            else={
              <>
                <If when={!props.docked && workspaceToRead() !== undefined}>
                  <Button
                    label={uiText("workspacePanel")}
                    icon="sidebar"
                    iconOnly
                    tone="ghost"
                    size={control.md}
                    iconSize={icon.md}
                    iconTestID="task-workspace-toggle"
                    expanded={workspaceOpen()}
                    onPress={() => workspaceChosen.set(!workspaceOpen())}
                  />
                </If>
                <StatusSelect item={item()} state={state} compact align="end" />
                <Button
                  label={uiText("archive")}
                  icon="archive"
                  iconOnly
                  tone="ghost"
                  size={control.md}
                  onPress={() => state.archive.set(true)}
                />
              </>
            }
          >
            <Button
              label={uiText("unarchive")}
              size={control.md}
              onPress={() =>
                void host.action(() =>
                  host.call("tasks", "unarchive", { taskId: props.id }),
                )
              }
            />
          </If>
        )}
      </If>
    </View>
  );

  return (
    <View
      testID="task-chat"
      style={{
        ...row,
        ...grow,
        alignItems: "stretch",
        backgroundColor: c().canvas,
      }}
    >
      <View style={grow}>{props.children(header)}</View>
      <If when={props.layout === "desktop" && workspaceShown()}>
        <View
          style={{
            width: paneWidth("panel"),
            borderLeftWidth: 1,
            borderColor: c().border,
            flexShrink: 0,
          }}
        >
          {workspacePanel()}
          <PaneHandle pane="panel" />
        </View>
      </If>
      <If when={props.layout !== "desktop" && workspaceShown()}>
        <Modal
          title={uiText("workspacePanel")}
          width={dialogWidth.sm}
          side={!phone()}
          sheet={phone()}
          phone={phone()}
          // A sheet is as tall as what it holds, and the list of changes is only as tall
          // as the room the panel leaves it: given no height, the sheet leaves it none,
          // and the list is not drawn. So the sheet is given one, as the chat's drawer is.
          height={phone() ? Math.max(0, windowSize().height - 104) : "100%"}
          onClose={() => workspaceChosen.set(false)}
        >
          {workspacePanel()}
        </Modal>
      </If>
    </View>
  );
}
