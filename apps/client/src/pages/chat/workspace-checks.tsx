/** Branch checks in the workspace dock. Only the provider's page can change the hosted PR. */
import type { JSX } from "nsh";
import { grow, SmoothScroll } from "../../components";
import { EmptyState, type EmptyStatus } from "../../components/empty-state";
import { uiText } from "../../i18n";
import { ReviewHeader } from "./workspace-checks-header";
import {
  Blocker,
  ChecksList,
  Comments,
  Conflicts,
} from "./workspace-checks-sections";
import { activeReview, type WorkspaceChecks } from "./workspace-checks-state";
import { FailureLine } from "./workspace-failure";

export function ChecksPane(props: {
  checks: WorkspaceChecks;
  draft?: ((text: string) => boolean) | undefined;
  onDraft?: (() => void) | undefined;
}): JSX.Element {
  const checks = props.checks;
  const failed = checks.failed;
  const error = (): boolean => checks.offline() || checks.unavailable();
  const placeholder = (): EmptyStatus => {
    if (error()) {
      return "error";
    }
    return checks.snapshot() === undefined ? "loading" : "empty";
  };
  const draft = (conflict: boolean): (() => void) | undefined => {
    const pr = checks.snapshot();
    const append = props.draft;
    if (!pr || !append || error() || checks.busy() || !activeReview(pr)) {
      return undefined;
    }
    return (): void => {
      const items = conflict
        ? pr.conflictFiles
        : failed().map((check) => check.name);
      const prompt = uiText(
        conflict ? "workspacePrConflictPrompt" : "workspacePrFailurePrompt",
        { url: pr.url, items: JSON.stringify((items ?? []).slice(0, 10)) },
      );
      if (append(prompt)) {
        props.onDraft?.();
      }
    };
  };
  return (
    <If
      when={checks.snapshot()}
      else={
        <EmptyState
          size="page"
          width="narrow"
          status={placeholder()}
          loading={uiText("workspacePrLoading")}
          error={{
            title: uiText(
              checks.offline() ? "problemOffline" : "workspacePrUnavailable",
            ),
            description: uiText("workspacePrUnavailableHint"),
            retry: checks.refresh,
            retrying: checks.busy(),
          }}
          empty={{
            title: uiText("workspacePrMissing", { branch: checks.branch() }),
            actions: [
              {
                label: uiText("workspacePrRefresh"),
                icon: "refresh",
                onPress: checks.refresh,
              },
            ],
          }}
        />
      }
    >
      {(pr) => (
        <SmoothScroll style={grow} testID="workspace-checks">
          <If when={error()}>
            <FailureLine
              text={uiText(
                checks.offline() ? "problemOffline" : "workspacePrStale",
              )}
            />
          </If>
          <ReviewHeader pr={pr()} checks={checks} />
          <If when={activeReview(pr()) && pr().mergeState === "conflicting"}>
            <Blocker
              conflict
              label={uiText("workspacePrConflicting")}
              draft={draft(true)}
            />
          </If>
          <If when={activeReview(pr()) && failed().length > 0}>
            <Blocker
              label={uiText(
                failed().length === 1
                  ? "workspacePrFailedOne"
                  : "workspacePrFailed",
                { count: failed().length },
              )}
              help={
                failed().some((one) => one.url !== undefined)
                  ? uiText("workspacePrChecksHelp")
                  : undefined
              }
              draft={draft(false)}
            />
          </If>
          <If when={activeReview(pr())}>
            <Conflicts pr={pr()} />
          </If>
          <ChecksList pr={pr()} />
          <Comments pr={pr()} />
        </SmoothScroll>
      )}
    </If>
  );
}
