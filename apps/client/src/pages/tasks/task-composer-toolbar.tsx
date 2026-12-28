import type {
  TaskBugReviewView,
  WorkspacePullRequestView,
  WorkspaceTarget,
} from "@yuki/client-contracts";
import { type JSX, View } from "nsh";
import { row, space } from "../../ui";
import { TaskStatusActions, type TaskStatusProps } from "./task-status-actions";
import { useHost } from "../../services/host";
import { ComposerGitBar, PullRequestBar } from "../chat/composer-git-bar";
import type { ComposerWorkspace } from "../chat/workspace-links";
import { BugReviewBadge } from "./bug-review";
import { chatGutter } from "./reading-column";

export function TaskComposerToolbar(
  props: TaskStatusProps & {
    taskId: string;
    pr: WorkspacePullRequestView | null;
    target: WorkspaceTarget | undefined;
    workspace: ComposerWorkspace | undefined;
    center: ComposerWorkspace["center"];
    readOnly: boolean;
    onOpenTask: (taskId: string) => void;
  },
): JSX.Element {
  const host = useHost();
  const phone = props.state.phone;
  const links = (): string[] | undefined =>
    props.state.task()?.pullRequestLinks;
  const review = (): TaskBugReviewView | undefined =>
    props.state.task()?.bugReview;
  const canChange = (): boolean => !props.readOnly && host.can("tasks.update");
  const statusActions = (): JSX.Element => (
    <If when={canChange()}>
      <TaskStatusActions state={props.state} narrow={props.narrow} />
    </If>
  );
  return (
    <If
      when={
        canChange() ||
        props.workspace?.target() !== undefined ||
        (links()?.length ?? 0) > 0 ||
        props.pr !== null ||
        review() !== undefined
      }
    >
      <View
        testID="composer-status-strip"
        style={{
          ...row,
          justifyContent: "flex-end",
          alignItems: "center",
          flexWrap: "wrap",
          gap: space[8],
          ...(props.readOnly
            ? {
                flexShrink: 0,
                paddingHorizontal: phone() ? space[12] : chatGutter,
                paddingTop: space[8],
              }
            : {}),
        }}
      >
        <If when={props.workspace}>
          {(workspace) => (
            <ComposerGitBar
              workspace={workspace()}
              afterBranch={statusActions}
              links={links()}
              phone={phone()}
              narrow={props.narrow}
            />
          )}
        </If>
        <If when={!props.workspace?.target()}>
          {statusActions()}
          <PullRequestBar
            current={props.pr}
            links={links()}
            target={props.target}
            center={props.readOnly ? props.center : undefined}
            phone={phone()}
            narrow={props.narrow}
          />
        </If>
        <BugReviewBadge
          taskId={props.taskId}
          review={review()}
          phone={phone()}
          onOpenTask={props.onOpenTask}
        />
      </View>
    </If>
  );
}
