import type {
  WorkspaceStatusView,
  WorkspacePullRequestView,
} from "@yuki/client-contracts";
import { computed, type JSX, View } from "nsh";
import {
  Button,
  colors,
  hint,
  Icon,
  Label,
  row,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../ui";
import { uiText } from "../../i18n";
import { createPressable } from "../../ui/behaviors";
import { touchSlop } from "../../ui/pointer";
import { copyWorkspaceText, openReview } from "./workspace-checks-header";
import { branchWords, pullRequestState } from "./workspace-policy";

const badgeStyle = {
  ...row,
  height: control.md,
  paddingHorizontal: space[4],
  gap: space[4],
  borderRadius: radius.sm,
  cursor: "pointer",
} as const;

export function Branch(props: {
  status: WorkspaceStatusView | undefined;
  placement?: "changes" | "composer";
}): JSX.Element {
  const c = colors();
  if (props.placement === "changes") {
    return (
      <View
        tooltip={hint(props.status?.path, c)}
        style={{ flex: 1, minWidth: 0 }}
      >
        <Label variant="small" mono weight={weight.medium} lines={1}>
          {branchWords(props.status)}
        </Label>
      </View>
    );
  }
  const branch = (): string | null => props.status?.branch ?? null;
  const press = createPressable({
    label: () => `${uiText("workspacePrCopyBranch")} · ${branch()}`,
    onPress: () => {
      const name = branch();
      if (name !== null) {
        void copyWorkspaceText(name);
      }
    },
  });
  return (
    <View style={{ ...row, flex: 1, minWidth: space[64] }}>
      <If
        when={branch()}
        else={
          <Label variant="caption" tone="muted" lines={1}>
            {uiText("workspaceBranchUnknown")}
          </Label>
        }
      >
        {(name) => (
          <View
            {...press.viewProps()}
            testID="composer-git-branch"
            hitSlop={touchSlop(control.md)}
            tooltip={hint(`${name()} · ${uiText("workspacePrCopyBranch")}`, c)}
            style={{
              ...badgeStyle,
              flexShrink: 1,
              minWidth: 0,
            }}
          >
            <Icon name="gitBranch" size={icon.sm} tone="muted" />
            <Label
              mono
              variant="caption"
              tone="mutedInk"
              lines={1}
              style={{ flexShrink: 1, minWidth: 0 }}
            >
              {name()}
            </Label>
          </View>
        )}
      </If>
    </View>
  );
}

export function PullRequestBadge(props: {
  pr: WorkspacePullRequestView | null;
  placement?: "changes" | "composer";
  phone?: boolean;
  checks?: (() => void) | undefined;
}): JSX.Element {
  const compact = props.placement === "changes";
  const prefix = compact ? "workspace-pr" : "composer-pr";
  const badge = computed(() => {
    const pr = props.pr;
    if (pr === null) {
      return null;
    }
    const meta = pullRequestState(pr.state);
    const details = { number: pr.number, state: meta.stateText };
    const label = uiText("workspacePrBadgeLabel", details);
    return {
      ...meta,
      pr,
      label: pr.state === "open" ? uiText("workspacePrNumber", details) : label,
      fullLabel:
        pr.title !== undefined && pr.title !== ""
          ? uiText("workspacePrBadgeTitle", { ...details, title: pr.title })
          : label,
    };
  });
  return (
    <If when={badge()}>
      {(meta) => (
        <View testID={`${prefix}-link`} style={{ flexShrink: 0 }}>
          <Button
            testID={`${prefix}-badge`}
            label={meta().label}
            accessibilityLabel={meta().fullLabel}
            tooltip={meta().fullLabel}
            icon={meta().icon}
            iconTestID={`${prefix}-${meta().pr.state}`}
            tone={compact ? "ghost" : "plain"}
            size={props.phone === true ? control.touch : control.sm}
            iconSize={icon.sm}
            labelVariant="caption"
            labelWeight={weight.medium}
            labelTone={meta().tone}
            onPress={() => {
              if (props.checks) {
                props.checks();
              } else {
                openReview(meta().pr.url);
              }
            }}
          />
        </View>
      )}
    </If>
  );
}

export function ChangeSummary(props: {
  status: WorkspaceStatusView;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  const count = (): NonNullable<WorkspaceStatusView["summary"]> =>
    props.status.summary ?? {
      scope: "working",
      files: props.status.changes.length,
      plus: props.status.plus,
      minus: props.status.minus,
      complete: !props.status.truncated,
    };
  const hasRows = (): boolean =>
    props.status.changes.length > 0 ||
    Boolean(props.status.comparison?.committed?.changes.length);
  const showLines = (): boolean =>
    count().complete && count().plus + count().minus > 0;
  const title = (): string =>
    count().scope === "branch"
      ? uiText("deliverySummary", {
          base: props.status.comparison?.target ?? "HEAD",
        })
      : uiText("workspaceScope");
  const files = (): string => {
    const n = count().files;
    if (n === 0) {
      return uiText("workspaceChangesTab");
    }
    if (props.status.summary === undefined && props.status.truncated) {
      return uiText("deliveryFilesAtLeast", { count: n });
    }
    return uiText(n === 1 ? "deliveryFile" : "deliveryFiles", { count: n });
  };
  const counts = (): string => `+${count().plus} −${count().minus}`;
  const press = createPressable({
    label: () =>
      count().files === 0
        ? files()
        : `${title()} · ${showLines() ? counts() : files()}`,
    onPress: props.onPress,
  });
  return (
    <If when={count().files || hasRows()}>
      <View
        {...press.viewProps()}
        testID="composer-git-changes"
        hitSlop={touchSlop(control.md)}
        tooltip={hint(count().files === 0 ? files() : title(), c)}
        style={badgeStyle}
      >
        <If when={count().scope === "working" && count().files > 0}>
          <Label variant="caption" tone="mutedInk">
            {uiText("workspaceWorking")}
          </Label>
        </If>
        <If
          when={showLines()}
          else={
            <Label variant="caption" tone="mutedInk">
              {files()}
            </Label>
          }
        >
          <Label variant="caption" mono tone="green">
            {`+${count().plus}`}
          </Label>
          <Label variant="caption" mono tone="red">
            {`−${count().minus}`}
          </Label>
        </If>
      </View>
    </If>
  );
}
