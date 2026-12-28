import type { WorkspaceTarget } from "@yuki/client-contracts";
import { computed, type JSX, signal, View } from "nsh";
import { Button, Label, control, row, space, weight } from "../../ui";
import { uiText } from "../../i18n";
import { isCodeReviewEnabled } from "../../plugins";
import { useHost } from "../../services/host";
import { changesTabId } from "./center-tabs-state";
import { Branch, ChangeSummary } from "./workspace-git-badges";
import { DeliveryActions } from "./delivery-dialog";
import { ComposerPullRequests } from "./pull-request-links";
import { createDelivery, deliveryStatus } from "./workspace-delivery";
import type { ComposerWorkspace } from "./workspace-links";
import {
  createWorkspaceState,
  useWorkspacePullRequest,
  workspaceIdentity,
  type WorkspaceState,
} from "./workspace-state";

interface BarProps {
  workspace: ComposerWorkspace;
  afterBranch?: () => JSX.Element;
  links?: string[] | undefined;
  phone: boolean;
  narrow: boolean;
}

export function ComposerGitBar(props: BarProps): JSX.Element {
  const host = useHost();
  const targets = computed(() => {
    const target = props.workspace.target();
    if (!target) {
      return [];
    }
    const key = workspaceIdentity(host, target);
    const mounted = props.workspace.panel();
    const panel = mounted?.key === key ? mounted : undefined;
    return [{ target, key, panel }];
  });
  return (
    <Each of={targets()} key={({ panel, key }) => panel ?? key}>
      {(entry) => {
        const { target, panel } = entry();
        const state =
          panel ?? createWorkspaceState(target, [], { summaryOnly: true });
        return <GitBar {...props} state={state} target={target} />;
      }}
    </Each>
  );
}

function GitBar(
  props: BarProps & { target: WorkspaceTarget; state: WorkspaceState },
): JSX.Element {
  const host = useHost();
  const status = props.state.status;
  // A new HEAD invalidates delivery confirmation, but not a task link being typed.
  const linkEditor = { open: signal(false), input: signal("") };
  const checkout = computed(() => {
    const current = status();
    if (
      !current ||
      current.path === "" ||
      current.isGit === false ||
      (current.isGit === undefined && current.branch === null)
    ) {
      return [];
    }
    const { taskId, directoryId } = props.target;
    const delivery =
      taskId !== undefined &&
      current.branch !== null &&
      current.branch !== "" &&
      host.status() === "open" &&
      host.can("taskWorkspace.delivery")
        ? {
            taskId,
            ...(directoryId !== undefined ? { directoryId } : {}),
            branch: current.branch,
          }
        : undefined;
    return [{ current, delivery }];
  });
  const bar = (
    <Each
      of={checkout()}
      key={({ current, delivery }) =>
        JSON.stringify([
          current.path,
          current.branch,
          current.headSha,
          Boolean(delivery),
        ])
      }
    >
      {(entry) => {
        const current = computed(() => entry().current);
        const target = entry().delivery;
        const delivery = target && createDelivery(target, props.state);
        const changes = (): void => {
          props.workspace.show(props.state.key, "changes");
        };
        const fallback = useWorkspacePullRequest(
          host,
          () => {
            const view = delivery?.view();
            return !delivery ||
              view === null ||
              (view && view.token === undefined && !view.pr)
              ? props.target
              : undefined;
          },
          () => current().branch,
        );
        const progress = computed(() => deliveryStatus(delivery?.view()));
        const review = computed(() => {
          const center = props.workspace.center;
          const checkoutStatus = current();
          const working = checkoutStatus.changes.length > 0;
          const committed = working
            ? undefined
            : checkoutStatus.comparison?.committed;
          if (
            !center ||
            props.target.taskId === undefined ||
            host.status() !== "open" ||
            !host.can("taskWorkspace.status") ||
            !(
              host.can("taskWorkspace.diff") ||
              host.can("taskWorkspace.diffBatch")
            ) ||
            !isCodeReviewEnabled(host) ||
            (!working && (committed?.changes.length ?? 0) === 0)
          ) {
            return null;
          }
          const id = changesTabId(props.target, Boolean(committed));
          const resume = center
            .tabs()
            .some(
              (tab) =>
                tab.kind === "changes" &&
                tab.id === id &&
                tab.committed === committed?.snapshot &&
                tab.review !== undefined,
            );
          return {
            label: uiText(
              resume ? "workspaceReviewContinue" : "workspaceReviewChanges",
            ),
            open: (): void => {
              center.openChanges({
                target: props.target,
                rootPath: checkoutStatus.path,
                guided: true,
                ...(committed
                  ? {
                      committed: committed.snapshot,
                      baseline: checkoutStatus.comparison?.target ?? undefined,
                    }
                  : {}),
              });
            },
          };
        });
        return (
          <View
            testID="composer-git-bar"
            style={{
              ...row,
              flex: 1,
              gap: space[4],
              minWidth: 0,
              flexWrap: "wrap",
              justifyContent: "flex-end",
            }}
          >
            <Branch status={current()} />
            {props.afterBranch?.()}
            <ComposerPullRequests
              current={delivery?.view()?.pr ?? fallback()}
              links={props.links}
              target={props.target}
              editor={linkEditor}
              phone={props.phone}
              checks={
                host.can("taskWorkspace.pullRequestDetails")
                  ? (): void => {
                      props.workspace.show(props.state.key, "checks");
                    }
                  : undefined
              }
            />
            <If when={progress()}>
              <Label
                variant="caption"
                tone="mutedInk"
                lines={1}
                style={{ flexShrink: 1, minWidth: 0 }}
              >
                {progress()}
              </Label>
            </If>
            <ChangeSummary status={current()} onPress={changes} />
            <If when={review()}>
              {(action) => (
                <Button
                  testID="composer-git-review"
                  icon={props.narrow ? undefined : "book"}
                  label={
                    props.narrow
                      ? uiText("workspaceReviewShort")
                      : action().label
                  }
                  accessibilityLabel={action().label}
                  tooltip={action().label}
                  size={control.md}
                  labelWeight={weight.medium}
                  tone="plain"
                  onPress={() => {
                    action().open();
                  }}
                />
              )}
            </If>
            <If when={delivery}>
              {(controller) => (
                <DeliveryActions
                  delivery={controller()}
                  status={current()}
                  phone={props.phone}
                  narrow={props.narrow}
                  onViewChanges={changes}
                />
              )}
            </If>
          </View>
        );
      }}
    </Each>
  );
  return (
    <>
      {bar}
      <If when={checkout().length === 0}>{props.afterBranch?.()}</If>
      <If
        when={
          checkout().length === 0 &&
          (status() !== undefined || props.state.failure() !== undefined) &&
          (props.links?.length ?? 0) > 0
        }
      >
        <ComposerPullRequests
          current={null}
          links={props.links}
          target={props.target}
          editor={linkEditor}
          phone={props.phone}
        />
      </If>
    </>
  );
}
