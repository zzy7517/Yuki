/** Branch checks in the workspace dock. Only the provider's page can change the hosted PR. */
import type {
  WorkspacePullRequestCheck,
  WorkspacePullRequestDetails,
} from "@yuki/client-contracts";
import { Clipboard, computed, openUrl, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  grow,
  Icon,
  Label,
  row,
  Selectable,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { canHover } from "../../components/menu";
import { showToast } from "../../components/toast";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import {
  localizedDateTime,
  relativeTime,
  shortDateTime,
} from "../../services/time-format";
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
import {
  activeReview,
  type createWorkspaceChecks,
} from "./workspace-checks-state";
import { FailureLine } from "./workspace-failure";
import { pullRequestState } from "./workspace-policy";

type Checks = ReturnType<typeof createWorkspaceChecks>;
type Review = WorkspacePullRequestDetails;
type Check = WorkspacePullRequestCheck;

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
const order = { failed: 0, pending: 1, passed: 2, skipped: 3 };
const sectionStyle = {
  paddingHorizontal: space[12],
  gap: space[8],
  minHeight: canHover ? control.lg : control.touch,
};

function openReview(url: string) {
  if (/^https?:\/\//.test(url)) void openUrl(url);
}

function copy(text: string) {
  void Clipboard.writeText(text).then(
    () => showToast({ title: uiText("copied") }),
    () =>
      showToast({ title: uiText("workspacePrCopyFailed"), tone: "warning" }),
  );
}

function ReviewHeader(props: { pr: Review; checks: Checks }) {
  const pr = () => props.pr;
  const meta = () => pullRequestState(pr().state);
  const mergeable = () => pr().mergeState === "mergeable";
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
          onPress={() => openReview(pr().url)}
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
          <ActionItem
            label={uiText("workspacePrExternal")}
            onSelect={() => openReview(pr().url)}
          />
          <ActionItem
            label={uiText("copyLink")}
            onSelect={() => copy(pr().url)}
          />
          <ActionItem
            label={uiText("workspacePrCopyBranch")}
            onSelect={() => copy(props.checks.branch())}
          />
        </ActionMenu>
      </View>
      <If when={pr().title}>
        <Selectable>
          <Label weight={weight.medium}>{pr().title}</Label>
        </Selectable>
      </If>
      <If when={pr().updatedAt}>
        {(date) => (
          <Label variant="caption" tone="muted">
            {uiText("workspacePrUpdated", {
              time: localizedDateTime(Date.parse(date())),
            })}
          </Label>
        )}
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
          onPress={() => openReview(pr().url)}
        />
      </If>
    </View>
  );
}

function Blocker(props: {
  conflict?: boolean;
  label: string;
  help?: string | undefined;
  draft?: (() => void) | undefined;
}) {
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
                props.conflict ? "workspacePrResolve" : "workspacePrFix",
              )}
              tooltip={uiText("workspacePrDraftHint")}
              icon="robot"
              labelTone={props.conflict ? "warningInk" : "ink"}
              size={control.md}
              tone="plain"
              onPress={() => draft()()}
            />
          )}
        </If>
      </View>
    </>
  );
}

function Conflicts(props: { pr: Review }) {
  const base = () =>
    [props.pr.baseBranch, props.pr.baseSha?.slice(0, 7)]
      .filter(Boolean)
      .join(" · ");
  return (
    <If
      when={(!!base() && !!props.pr.behind) || !!props.pr.conflictFiles?.length}
    >
      <Separator />
      <View style={{ padding: space[12], gap: space[8] }}>
        <If when={!!base() && !!props.pr.behind}>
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

function CheckMark(props: { state: Check["state"]; size: number }) {
  const c = colors();
  const mark = () => marks[props.state];
  return (
    <If
      when={props.state === "failed"}
      else={<Icon name={mark().icon} tone={mark().tone} size={props.size} />}
    >
      <StatusDot color={c().red} failed size={props.size} />
    </If>
  );
}

function CheckRow(props: { check: Check }) {
  const c = colors();
  const item = () => props.check;
  const elapsed = () => {
    const start = Date.parse(item().startedAt ?? "");
    const end = Date.parse(item().completedAt ?? "");
    return end >= start ? formatDuration(end - start) : "";
  };
  const time = () => {
    const at = Date.parse(item().completedAt ?? item().startedAt ?? "");
    if (!Number.isFinite(at)) return "";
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
      <If when={time()}>
        <Label variant="caption" tone="muted">
          {time()}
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
            onPress={() => openReview(url())}
          />
        )}
      </If>
    </View>
  );
}

function MoreDetails(props: { pr: Review; discussion?: boolean }) {
  return (
    <Button
      label={uiText(
        props.discussion ? "workspacePrDiscussion" : "workspacePrIncomplete",
      )}
      end="external"
      size={control.md}
      tone="ghost"
      onPress={() => openReview(props.pr.url)}
    />
  );
}

function ChecksList(props: { pr: Review }) {
  const items = computed(() =>
    [...(props.pr.checks ?? [])].sort(
      (a, b) => order[a.state] - order[b.state],
    ),
  );
  const summary = computed(() =>
    (["passed", "failed", "pending", "skipped"] as const).flatMap((state) => {
      const count = items().filter((item) => item.state === state).length;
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
            when={props.pr.checks && !props.pr.checksTruncated}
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

function Comments(props: { pr: Review }) {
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
                onPress={() => openReview(item().url ?? props.pr.url)}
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

export function ChecksPane(props: {
  checks: Checks;
  draft?: ((text: string) => boolean) | undefined;
  onDraft?: (() => void) | undefined;
}) {
  const checks = props.checks;
  const failed = checks.failed;
  const draft = (conflict: boolean) => {
    const pr = checks.snapshot();
    if (
      !pr ||
      !activeReview(pr) ||
      checks.unavailable() ||
      checks.offline() ||
      checks.busy()
    )
      return;
    const append = props.draft;
    if (!append) return;
    return () => {
      const items = conflict
        ? pr.conflictFiles
        : failed().map((check) => check.name);
      const inserted = append(
        uiText(
          conflict ? "workspacePrConflictPrompt" : "workspacePrFailurePrompt",
          {
            url: pr.url,
            items: JSON.stringify((items ?? []).slice(0, 10)),
          },
        ),
      );
      if (inserted) props.onDraft?.();
    };
  };
  const error = () => checks.offline() || checks.unavailable();
  return (
    <If
      when={checks.snapshot()}
      else={
        <EmptyState
          size="page"
          width="narrow"
          status={
            error()
              ? "error"
              : checks.snapshot() === undefined
                ? "loading"
                : "empty"
          }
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
                failed().some((one) => one.url)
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
