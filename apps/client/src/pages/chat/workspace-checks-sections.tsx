import type {
  WorkspacePullRequestCheck as Check,
  WorkspacePullRequestDetails as Review,
} from "@yuki/client-contracts";
import { computed, type JSX, View } from "nsh";
import { Button, colors, grow, Icon, Label, row } from "../../components";
import { canHover } from "../../components/menu";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { relativeTime, shortDateTime } from "../../services/time-format";
import {
  Badge,
  CopyButton,
  Disclosure,
  hint,
  ListRow,
  Separator,
  StatusDot,
} from "../../ui";
import { formatDuration } from "../../usage/format";
import { openReview } from "./workspace-checks-header";

const marks = {
  passed: { icon: "check", tone: "green", count: "workspacePrPassedCount" },
  failed: { icon: "close", tone: "red", count: "workspacePrFailedCount" },
  pending: { icon: "clock", tone: "blue", count: "workspacePrPendingCount" },
  skipped: {
    icon: "arrowRight",
    tone: "muted",
    count: "workspacePrSkippedCount",
  },
} as const;

const sectionStyle = {
  paddingHorizontal: space[12],
  gap: space[8],
  minHeight: canHover ? control.lg : control.touch,
};

export function Blocker(props: {
  conflict?: boolean;
  label: string;
  help?: string | undefined;
  draft?: (() => void) | undefined;
}): JSX.Element {
  const c = colors();
  return (
    <>
      <Separator />
      <View style={{ ...row, ...sectionStyle, paddingVertical: space[8] }}>
        <If
          when={props.conflict}
          else={<StatusDot size={icon.md} color={c().red} failed />}
        >
          <Icon name="warning" tone="warning" size={icon.md} />
        </If>
        <View style={grow}>
          <Label variant="small" weight={weight.medium}>
            {props.label}
          </Label>
          <If
            when={props.help ?? (props.draft && uiText("workspacePrDraftHint"))}
          >
            {(help) => (
              <Label variant="caption" tone="muted">
                {help()}
              </Label>
            )}
          </If>
        </View>
        <If when={props.draft}>
          {(draft) => (
            <Button
              label={uiText(
                props.conflict === true
                  ? "workspacePrResolve"
                  : "workspacePrFix",
              )}
              tooltip={uiText("workspacePrDraftHint")}
              icon="robot"
              labelTone={props.conflict === true ? "warningInk" : "ink"}
              size={control.md}
              tone="plain"
              onPress={draft()}
            />
          )}
        </If>
      </View>
    </>
  );
}

export function Conflicts(props: { pr: Review }): JSX.Element {
  const base = (): string =>
    [props.pr.baseBranch, props.pr.baseSha?.slice(0, 7)]
      .filter(Boolean)
      .join(" · ");
  const behind = (): boolean => base() !== "" && (props.pr.behind ?? 0) > 0;
  return (
    <If when={behind() || (props.pr.conflictFiles?.length ?? 0) > 0}>
      <Separator />
      <View style={{ padding: space[12], gap: space[8] }}>
        <If when={behind()}>
          <Label variant="small" tone="muted">
            {uiText(
              props.pr.behind === 1
                ? "workspacePrBehindOne"
                : "workspacePrBehind",
              {
                count: props.pr.behind,
                base: base(),
              },
            )}
          </Label>
        </If>
        <If when={props.pr.conflictFiles?.length}>
          <View style={{ ...row, gap: space[4] }}>
            <Icon name="files" size={icon.sm} tone="muted" />
            <Label variant="small" tone="muted">
              {uiText("workspacePrFiles")}
            </Label>
          </View>
          <Each of={props.pr.conflictFiles ?? []}>
            {(file) => (
              <View style={{ ...row, gap: space[4] }}>
                <Label mono variant="small" style={{ flex: 1 }}>
                  {file()}
                </Label>
                <CopyButton
                  value={file()}
                  label={uiText("copy")}
                  tone="ghost"
                  iconOnly
                  size={control.sm}
                />
              </View>
            )}
          </Each>
          <If when={props.pr.conflictFilesTruncated}>
            <MoreDetails pr={props.pr} />
          </If>
        </If>
      </View>
    </If>
  );
}

function CheckMark(props: {
  state: Check["state"];
  size: number;
}): JSX.Element {
  const c = colors();
  const mark = (): (typeof marks)[Check["state"]] => marks[props.state];
  return (
    <If
      when={props.state === "failed"}
      else={<Icon name={mark().icon} tone={mark().tone} size={props.size} />}
    >
      <StatusDot color={c().red} failed size={props.size} />
    </If>
  );
}

function CheckRow(props: { check: Check }): JSX.Element {
  const c = colors();
  const item = (): Check => props.check;
  const elapsed = (): string => {
    const start = Date.parse(item().startedAt ?? "");
    const end = Date.parse(item().completedAt ?? "");
    return end >= start ? formatDuration(end - start) : "";
  };
  const timing = (): string => {
    const at = Date.parse(item().completedAt ?? item().startedAt ?? "");
    if (!Number.isFinite(at)) {
      return "";
    }
    const age = Date.now() - at;
    const time = relativeTime(at);
    const when =
      age >= 60_000 && age < 86_400_000 ? uiText("taskAgo", { time }) : time;
    return [elapsed(), when].filter(Boolean).join(" · ");
  };
  return (
    <View style={{ ...row, ...sectionStyle, paddingVertical: space[4] }}>
      <CheckMark state={item().state} size={icon.md} />
      <View style={grow} tooltip={hint(item().name, c)}>
        <Label variant="small" lines={2}>
          {item().name}
        </Label>
      </View>
      <If when={timing()}>
        <Label variant="caption" tone="muted">
          {timing()}
        </Label>
      </If>
      <If when={item().url}>
        {(url) => (
          <Button
            label={item().name}
            tooltip={url()}
            icon="external"
            iconOnly
            iconSize={icon.sm}
            size={control.sm}
            tone="ghost"
            labelTone="muted"
            onPress={() => {
              openReview(url());
            }}
          />
        )}
      </If>
    </View>
  );
}

function MoreDetails(props: { pr: Review; discussion?: boolean }): JSX.Element {
  return (
    <Button
      label={uiText(
        props.discussion === true
          ? "workspacePrDiscussion"
          : "workspacePrIncomplete",
      )}
      end="external"
      size={control.md}
      tone="ghost"
      onPress={() => {
        openReview(props.pr.url);
      }}
    />
  );
}

export function ChecksList(props: { pr: Review }): JSX.Element {
  const checks = computed(() => {
    // Preserve provider order within each group, showing failures first.
    const grouped: Record<Check["state"], Check[]> = {
      failed: [],
      pending: [],
      passed: [],
      skipped: [],
    };
    for (const check of props.pr.checks ?? []) {
      grouped[check.state].push(check);
    }
    return grouped;
  });
  const items = computed(() => Object.values(checks()).flat());
  const summary = computed(() =>
    (["passed", "failed", "pending", "skipped"] as const).flatMap((state) => {
      const count = checks()[state].length;
      return count
        ? [{ state, label: uiText(marks[state].count, { count }) }]
        : [];
    }),
  );
  return (
    <>
      <Separator />
      <If
        when={items().length}
        else={
          <If
            when={props.pr.checks && props.pr.checksTruncated !== true}
            else={<MoreDetails pr={props.pr} />}
          >
            <Label variant="small" tone="muted" style={{ padding: space[12] }}>
              {uiText("workspacePrNoChecks")}
            </Label>
          </If>
        }
      >
        <Disclosure.Root defaultOpen>
          <Disclosure.Trigger
            label={uiText("workspaceChecksTab")}
            accessibilityLabel={summary()
              .map((entry) => entry.label)
              .join(", ")}
            style={sectionStyle}
          >
            <View style={{ ...row, flexWrap: "wrap", gap: space[8], flex: 1 }}>
              <Each of={summary()}>
                {(entry) => (
                  <Badge
                    size="caption"
                    label={entry().label}
                    textTone="mutedInk"
                    leading={<CheckMark state={entry().state} size={icon.sm} />}
                  />
                )}
              </Each>
            </View>
          </Disclosure.Trigger>
          <Disclosure.Content>
            <Each of={items()}>{(item) => <CheckRow check={item()} />}</Each>
            <If when={props.pr.checksTruncated}>
              <MoreDetails pr={props.pr} />
            </If>
          </Disclosure.Content>
        </Disclosure.Root>
      </If>
    </>
  );
}

export function Comments(props: { pr: Review }): JSX.Element {
  return (
    <>
      <Separator />
      <Disclosure.Root defaultOpen>
        <Disclosure.Trigger
          label={uiText("workspacePrComments")}
          style={sectionStyle}
        >
          <Icon name="chat" tone="muted" size={icon.sm} />
          <Label variant="small" tone="muted">
            {uiText("workspacePrComments")}
          </Label>
          <If when={props.pr.comments?.length}>
            <Label variant="caption" tone="muted">
              {props.pr.comments?.length}
            </Label>
          </If>
        </Disclosure.Trigger>
        <Disclosure.Content>
          <Each of={props.pr.comments ?? []}>
            {(item) => (
              <ListRow
                title={[item().author, shortDateTime(item().createdAt ?? null)]
                  .filter(Boolean)
                  .join(" · ")}
                detail={item().body}
                detailLines={5}
                onPress={() => {
                  openReview(item().url ?? props.pr.url);
                }}
                trailing={<Icon name="external" tone="muted" size={icon.sm} />}
              />
            )}
          </Each>
          <MoreDetails pr={props.pr} discussion />
        </Disclosure.Content>
      </Disclosure.Root>
    </>
  );
}
