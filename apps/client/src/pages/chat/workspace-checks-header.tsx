import type { WorkspacePullRequestDetails } from "@yuki/client-contracts";
import { Clipboard, type JSX, openUrl, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  grow,
  Label,
  row,
  Selectable,
} from "../../components";
import { showToast } from "../../components/toast";
import { control, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { localizedDateTime } from "../../services/time-format";
import { Badge } from "../../ui";
import type { WorkspaceChecks } from "./workspace-checks-state";
import { pullRequestState } from "./workspace-policy";

export function openReview(url: string): void {
  if (/^https?:\/\//u.test(url)) {
    void openUrl(url);
  }
}

async function copy(text: string): Promise<void> {
  try {
    await Clipboard.writeText(text);
    showToast({ title: uiText("copied") });
  } catch {
    showToast({ title: uiText("workspacePrCopyFailed"), tone: "warning" });
  }
}

export function ReviewHeader(props: {
  pr: WorkspacePullRequestDetails;
  checks: WorkspaceChecks;
}): JSX.Element {
  const pr = (): WorkspacePullRequestDetails => props.pr;
  const open = (): void => {
    openReview(pr().url);
  };
  const meta = (): ReturnType<typeof pullRequestState> =>
    pullRequestState(pr().state);
  const mergeable = (): boolean => pr().mergeState === "mergeable";
  return (
    <View style={{ padding: space[12], gap: space[8] }}>
      <View style={{ ...row, gap: space[4] }}>
        <Button
          icon={meta().icon}
          label={uiText("workspacePrNumber", { number: pr().number })}
          tooltip={uiText("workspacePrExternal")}
          tone="ghost"
          size={control.md}
          labelWeight={weight.strong}
          onPress={open}
        />
        <Badge size="caption" label={meta().stateText} textTone={meta().tone} />
        <View style={grow} />
        <Button
          label={uiText("workspacePrRefresh")}
          icon="refresh"
          iconOnly
          tone="ghost"
          size={control.md}
          busy={props.checks.busy()}
          disabled={props.checks.offline()}
          spinIcon
          onPress={props.checks.refresh}
        />
        <ActionMenu label={uiText("workspacePrActions")}>
          <ActionItem label={uiText("workspacePrExternal")} onSelect={open} />
          <ActionItem
            label={uiText("copyLink")}
            onSelect={() => void copy(pr().url)}
          />
          <ActionItem
            label={uiText("workspacePrCopyBranch")}
            onSelect={() => void copy(props.checks.branch())}
          />
        </ActionMenu>
      </View>
      <If when={pr().title}>
        <Selectable>
          <Label weight={weight.medium}>{pr().title}</Label>
        </Selectable>
      </If>
      <If when={pr().updatedAt}>
        {(date) => {
          const time = (): string => localizedDateTime(Date.parse(date()));
          return (
            <Label variant="caption" tone="muted">
              {uiText("workspacePrUpdated", { time: time() })}
            </Label>
          );
        }}
      </If>
      <If
        when={
          pr().state === "open" &&
          (mergeable() || pr().mergeState === "blocked") &&
          !props.checks.unavailable() &&
          !props.checks.offline()
        }
      >
        <Button
          label={uiText(
            mergeable() ? "workspacePrMerge" : "workspacePrBlocked",
          )}
          icon="gitMerge"
          end="external"
          labelTone={mergeable() ? "green" : "muted"}
          tone="plain"
          size={control.md}
          onPress={open}
        />
      </If>
    </View>
  );
}
