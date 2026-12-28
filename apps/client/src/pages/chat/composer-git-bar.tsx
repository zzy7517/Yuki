import type { WorkspaceTarget } from "@yuki/client-contracts";
import { computed, type JSX, signal, type Signal, View } from "nsh";
import { Label, row, space } from "../../ui";
import { useHost } from "../../services/host";
import { ReviewEntry } from "./workspace-review-picker";
import { Branch, ChangeSummary } from "./workspace-git-badges";
import { DeliveryActions } from "./delivery-dialog";
import {
  ComposerPullRequests,
  type ComposerPullRequestProps,
} from "./pull-request-links";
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

/** A read-only task or an unavailable checkout can still show linked pull requests. */
export function PullRequestBar(
  props: ComposerPullRequestProps & {
    center: ComposerWorkspace["center"];
    narrow: boolean;
    selection?: Signal<ReadonlySet<string> | undefined>;
  },
): JSX.Element {
  return (
    <>
      <ComposerPullRequests {...props} />
      <If when={props.center && props.target}>
        {(target) => (
          <ReviewEntry
            center={props.center}
            selection={props.selection}
            target={target()}
            links={props.links}
            phone={props.phone}
            narrow={props.narrow}
          />
        )}
      </If>
    </>
  );
}

function GitBar(
  props: BarProps & { target: WorkspaceTarget; state: WorkspaceState },
): JSX.Element {
  const host = useHost();
  const status = props.state.status;
  // A new HEAD invalidates delivery confirmation, but task links and PR choices remain valid.
  const linkEditor = { open: signal(false), input: signal("") };
  const reviewSelection = signal<ReadonlySet<string> | undefined>();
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
            <ReviewEntry
              center={props.workspace.center}
              selection={reviewSelection}
              links={props.links}
              target={props.target}
              phone={props.phone}
              narrow={props.narrow}
              status={current()}
            />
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
        <PullRequestBar
          current={null}
          links={props.links}
          target={props.target}
          editor={linkEditor}
          center={props.workspace.center}
          selection={reviewSelection}
          phone={props.phone}
          narrow={props.narrow}
        />
      </If>
    </>
  );
}
