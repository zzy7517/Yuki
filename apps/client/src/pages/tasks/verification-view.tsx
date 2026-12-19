import type {
  TaskVerificationBatchView,
  TaskVerificationBrief,
  TaskVerificationEvaluation,
  TaskVerificationOutcome,
  TaskVerificationReason,
  TaskVerificationRecordView,
  TaskVerificationSection,
  TaskVerificationStatus,
} from "@eta/client-contracts";
import type { light } from "../../components/theme";
import { signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { StatusDot } from "../../components/status-dot";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { relativeTime, useHost } from "../../services/host";
import { Badge, CodeBlock, Disclosure } from "../../ui";

const historyMaxHeight = 280;
const selectMenuWidth = 220;

export function shortHead(head: string | null | undefined): string {
  return head ? head.slice(0, 7) : "";
}

export function verificationTextTone(
  status: TaskVerificationStatus,
  verifying = false,
): keyof typeof light {
  if (verifying) return "blue";
  switch (status) {
    case "passed":
      return "green";
    case "failed":
      return "red";
    case "stale":
    case "self_reported":
      return "warningInk";
    case "unverified":
      return "muted";
  }
}

export function VerificationDot(props: {
  status: TaskVerificationStatus;
  verifying?: boolean;
  testID?: string;
}) {
  const c = colors();
  const dotColor = () => {
    if (props.verifying) return c().blue;
    switch (props.status) {
      case "passed":
        return c().green;
      case "failed":
        return c().red;
      case "stale":
      case "self_reported":
        return c().warning;
      case "unverified":
        return c().faint;
    }
  };
  return (
    <StatusDot
      testID={props.testID}
      color={dotColor()}
      running={props.verifying === true}
      failed={!props.verifying && props.status === "failed"}
    />
  );
}

export function verificationStatusLabel(
  brief: Pick<
    TaskVerificationBrief,
    "status" | "verifiedHead" | "clean" | "verifying"
  >,
  compact = false,
): string {
  if (brief.verifying) return uiText("verificationStatusRunning");
  switch (brief.status) {
    case "passed": {
      const head = shortHead(brief.verifiedHead);
      if (!head || compact) return uiText("verificationStatusPassed");
      if (brief.clean === false) {
        return uiText("verificationStatusPassedDirty", { head });
      }
      return uiText("verificationStatusPassedAt", { head });
    }
    case "failed":
      return uiText("verificationStatusFailed");
    case "stale":
      return uiText("verificationStatusStale");
    case "self_reported":
      return uiText("verificationStatusSelfReported");
    case "unverified":
      return uiText("verificationStatusUnverified");
  }
}

export function verificationReasonText(
  info: Pick<
    TaskVerificationEvaluation,
    | "reason"
    | "verifiedHead"
    | "currentHead"
    | "clean"
    | "passedChecks"
    | "totalChecks"
  >,
): string {
  const reason: TaskVerificationReason = info.reason;
  switch (reason) {
    case "verified": {
      const head = shortHead(info.verifiedHead) || shortHead(info.currentHead);
      return info.clean === false
        ? uiText("verificationReasonVerifiedDirty", { head })
        : uiText("verificationReasonVerified", { head });
    }
    case "no_project":
      return uiText("verificationReasonNoProject");
    case "no_checks_configured":
      return uiText("verificationReasonNoChecks");
    case "not_run":
      return uiText("verificationReasonNotRun");
    case "worker_self_report":
      return uiText("verificationReasonSelfReport");
    case "check_failed":
      return uiText("verificationReasonFailed");
    case "check_timed_out":
      return uiText("verificationReasonTimedOut");
    case "check_missing":
      return uiText("verificationReasonMissingProgram");
    case "check_error":
      return uiText("verificationReasonCheckError");
    case "changed_during_check":
      return uiText("verificationReasonChangedDuring");
    case "head_changed": {
      const verified = shortHead(info.verifiedHead);
      const current = shortHead(info.currentHead);
      if (verified && current) {
        return uiText("verificationReasonHeadChanged", { verified, current });
      }
      return uiText("verificationReasonHeadMoved");
    }
    case "staged_changed":
      return uiText("verificationReasonStagedChanged");
    case "unstaged_changed":
      return uiText("verificationReasonUnstagedChanged");
    case "untracked_changed":
      return uiText("verificationReasonUntrackedChanged");
    case "check_config_changed":
      return uiText("verificationReasonConfigChanged");
    case "missing_required_check":
      return uiText("verificationReasonMissingCheck", {
        passed: info.passedChecks,
        total: info.totalChecks,
      });
    case "missing_workspace_check":
      return uiText("verificationReasonMissingWorkspace");
    case "workspace_unversioned":
      return uiText("verificationReasonUnversioned");
    case "state_unconfirmable":
      return uiText("verificationReasonUnconfirmable");
    case "workspace_missing":
      return uiText("verificationReasonWorkspaceMissing");
    case "machine_offline":
      return uiText("verificationReasonMachineOffline");
    case "remote_unsupported":
      return uiText("verificationReasonRemoteUnsupported");
  }
}

export function VerificationBadge(props: {
  brief: TaskVerificationBrief;
  compact?: boolean;
  size?: "caption" | "small";
}) {
  return (
    <Badge
      size={props.size ?? "caption"}
      label={verificationStatusLabel(props.brief, props.compact)}
      textTone={verificationTextTone(
        props.brief.status,
        props.brief.verifying === true,
      )}
      leading={
        <VerificationDot
          status={props.brief.status}
          verifying={props.brief.verifying === true}
        />
      }
    />
  );
}

function outcomeStatusOf(
  record: TaskVerificationRecordView,
): TaskVerificationStatus {
  if (record.source === "worker_self_report") return "self_reported";
  if (record.outcome !== "passed") return "failed";
  if (record.changedDuringRun) return "stale";
  if (!record.after?.isGit || !record.after.head || !record.after.stateDigest) {
    return "unverified";
  }
  return "passed";
}

function outcomeDetailText(
  outcome: TaskVerificationOutcome,
  exitCode: number | null,
): string {
  switch (outcome) {
    case "timed_out":
      return uiText("verificationOutcomeTimedOut");
    case "missing_program":
      return uiText("verificationOutcomeMissing");
    case "too_much_output":
      return uiText("verificationOutcomeTooMuch");
    case "error":
      return uiText("verificationOutcomeError");
    case "self_reported":
      return uiText("verificationSourceSelf");
    case "passed":
    case "failed":
      return exitCode === null
        ? ""
        : uiText("verificationExitCode", { code: exitCode });
  }
}

export function TaskVerificationBar(props: {
  section: TaskVerificationSection;
  phone: boolean;
  archived: boolean;
  runningAction: boolean;
  onRunChecks: (checkIds?: string[]) => void;
  onRefresh: () => void;
}) {
  const host = useHost();
  const c = colors();
  const expanded = signal(false);

  const evaluation = () => props.section.evaluation;
  const verifying = () => props.section.verifying || props.runningAction;
  const checks = () => props.section.configuredChecks;
  const history = () => props.section.history;
  const hasPriorRun = () =>
    history().some((batch) => batch.source === "project_check");

  const actorText = (batch: TaskVerificationBatchView): string => {
    if (batch.actor.kind === "user") return uiText("verificationByUser");
    const agentName = batch.actor.agentId
      ? (host.agent(batch.actor.agentId)?.name ?? batch.actor.agentId)
      : "";
    return uiText("verificationByAgent", {
      name: agentName || uiText("agent"),
    });
  };

  return (
    <View
      testID="task-verification-bar"
      style={{
        borderBottomWidth: 1,
        borderColor: c().border,
        backgroundColor: c().surface,
      }}
    >
      <Disclosure.Root open={expanded} onOpenChange={expanded.set}>
        <View
          style={{
            ...row,
            alignItems: "center",
            gap: space[8],
            paddingHorizontal: space[16],
            paddingVertical: space[4],
          }}
        >
          <Disclosure.Trigger
            label={uiText("verificationTitle")}
            style={{
              flex: 1,
              minWidth: 0,
              minHeight: props.phone ? control.touch : control.md,
              gap: space[8],
            }}
          >
            <VerificationDot
              testID="task-verification-dot"
              status={evaluation().status}
              verifying={verifying()}
            />
            <Label
              variant="small"
              weight={weight.medium}
              tone={verificationTextTone(evaluation().status, verifying())}
              lines={1}
              style={{ flexShrink: 0 }}
            >
              {verificationStatusLabel({
                status: evaluation().status,
                verifiedHead: evaluation().verifiedHead,
                clean: evaluation().clean,
                verifying: verifying(),
              })}
            </Label>
            <If when={!props.phone}>
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ flex: 1, minWidth: 0 }}
              >
                {verificationReasonText(evaluation())}
              </Label>
            </If>
          </Disclosure.Trigger>

          <If when={!props.archived && checks().length > 0}>
            <If when={checks().length > 1}>
              <ActionMenu
                label={uiText("verificationSelectMenu")}
                icon="sliders"
                iconSize={icon.sm}
                popupWidth={selectMenuWidth}
                disabled={!evaluation().canRun || verifying()}
                triggerStyle={{
                  height: props.phone ? control.touch : control.sm,
                  minWidth: props.phone ? control.touch : control.sm,
                }}
              >
                <ActionItem
                  label={uiText("verificationRunEnabled")}
                  onSelect={() => props.onRunChecks()}
                />
                <Each of={checks()} key={(item) => item.id}>
                  {(item) => (
                    <ActionItem
                      label={uiText("verificationRunSingle", {
                        name: item().name,
                      })}
                      onSelect={() => props.onRunChecks([item().id])}
                    />
                  )}
                </Each>
              </ActionMenu>
            </If>
            <Button
              label={uiText(
                hasPriorRun() ? "verificationRerunAll" : "verificationRunAll",
              )}
              icon="play"
              size={props.phone ? control.touch : control.sm}
              busy={verifying()}
              disabled={!evaluation().canRun || verifying()}
              onPress={() => props.onRunChecks()}
            />
          </If>
        </View>

        <Disclosure.Content>
          <View
            testID="task-verification-details"
            style={{
              paddingHorizontal: space[16],
              paddingBottom: space[12],
              gap: space[8],
              borderTopWidth: 1,
              borderColor: c().border,
            }}
          >
            <View
              style={{
                ...row,
                alignItems: "center",
                gap: space[8],
                paddingTop: space[8],
                flexWrap: "wrap",
              }}
            >
              <Label variant="caption" tone="muted" style={{ flex: 1 }}>
                {verificationReasonText(evaluation())}
              </Label>
              <Button
                label={uiText("verificationRefreshState")}
                tooltip={uiText("verificationRefreshState")}
                icon="refresh"
                iconOnly
                tone="ghost"
                size={props.phone ? control.touch : control.sm}
                iconSize={icon.sm}
                disabled={verifying()}
                onPress={props.onRefresh}
              />
            </View>

            <If when={evaluation().currentHead || evaluation().dirty}>
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  gap: space[8],
                  flexWrap: "wrap",
                }}
              >
                <Label variant="caption" tone="muted">
                  {uiText("verificationCurrentStateLabel")}
                </Label>
                <If when={evaluation().currentHead}>
                  {(head) => (
                    <Label variant="caption" mono tone="ink">
                      {shortHead(head())}
                    </Label>
                  )}
                </If>
                <If
                  when={evaluation().clean === true}
                  else={
                    <If when={evaluation().dirty}>
                      {(dirty) => (
                        <Label variant="caption" tone="warningInk">
                          {uiText("verificationDirtyTree", {
                            staged: dirty().staged,
                            unstaged: dirty().unstaged,
                            untracked: dirty().untracked,
                          })}
                        </Label>
                      )}
                    </If>
                  }
                >
                  <Label variant="caption" tone="muted">
                    {uiText("verificationCleanTree")}
                  </Label>
                </If>
              </View>
            </If>

            <If when={evaluation().checks.length > 0}>
              <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                <Each of={evaluation().checks} key={(item) => item.checkId}>
                  {(item) => (
                    <Badge
                      size="caption"
                      label={item().checkName}
                      textTone={verificationTextTone(item().status)}
                      leading={<VerificationDot status={item().status} />}
                    />
                  )}
                </Each>
              </View>
            </If>

            <If when={history().length > 0}>
              <Label variant="caption" tone="muted" weight={weight.medium}>
                {uiText("verificationHistoryHeading")}
              </Label>
              <SmoothScroll style={{ maxHeight: historyMaxHeight }}>
                <View style={{ gap: space[8] }}>
                  <Each of={history()} key={(batch) => batch.batchId}>
                    {(batch) => (
                      <View
                        style={{
                          borderWidth: 1,
                          borderColor: c().border,
                          backgroundColor: c().canvas,
                          padding: space[8],
                          gap: space[8],
                        }}
                      >
                        <View
                          style={{
                            ...row,
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: space[8],
                            flexWrap: "wrap",
                          }}
                        >
                          <Label variant="caption" tone="muted">
                            {batch().source === "worker_self_report"
                              ? uiText("verificationSourceSelf")
                              : uiText("verificationSourceProject", {
                                  version: batch().projectChecksVersion ?? 0,
                                })}
                          </Label>
                          <Label variant="caption" tone="muted">
                            {actorText(batch())}
                          </Label>
                          <Label variant="caption" tone="muted">
                            {relativeTime(batch().finishedAt)}
                          </Label>
                        </View>
                        <Each of={batch().records} key={(record) => record.id}>
                          {(record) => {
                            const status = () => outcomeStatusOf(record());
                            const beforeSha = () =>
                              shortHead(record().before?.head);
                            const afterSha = () =>
                              shortHead(record().after?.head);
                            return (
                              <View style={{ gap: space[4] }}>
                                <View
                                  style={{
                                    ...row,
                                    alignItems: "center",
                                    gap: space[8],
                                    flexWrap: "wrap",
                                  }}
                                >
                                  <VerificationDot status={status()} />
                                  <Label
                                    variant="small"
                                    weight={weight.medium}
                                    tone={verificationTextTone(status())}
                                  >
                                    {record().checkName}
                                  </Label>
                                  <If
                                    when={outcomeDetailText(
                                      record().outcome,
                                      record().exitCode,
                                    )}
                                  >
                                    {(detail) => (
                                      <Label
                                        variant="caption"
                                        mono={
                                          record().outcome === "passed" ||
                                          record().outcome === "failed"
                                        }
                                        tone="muted"
                                      >
                                        {detail()}
                                      </Label>
                                    )}
                                  </If>
                                  <If when={beforeSha() || afterSha()}>
                                    <Label variant="caption" mono tone="muted">
                                      {beforeSha() &&
                                      afterSha() &&
                                      beforeSha() !== afterSha()
                                        ? uiText(
                                            "verificationVersionBeforeAfter",
                                            {
                                              before: beforeSha(),
                                              after: afterSha(),
                                            },
                                          )
                                        : afterSha() || beforeSha()}
                                    </Label>
                                  </If>
                                  <If when={record().changedDuringRun}>
                                    <Label variant="caption" tone="warningInk">
                                      {uiText("verificationChangedMidRun")}
                                    </Label>
                                  </If>
                                </View>
                                <If when={record().checkCommand}>
                                  {(cmd) => (
                                    <Label
                                      variant="caption"
                                      mono
                                      tone="muted"
                                      lines={1}
                                    >
                                      {cmd()}
                                    </Label>
                                  )}
                                </If>
                                <If when={record().workspacePath}>
                                  <Label
                                    variant="caption"
                                    mono
                                    tone="faint"
                                    lines={1}
                                  >
                                    {record().workspacePath}
                                  </Label>
                                </If>
                                <If when={record().summary.trim().length > 0}>
                                  <CodeBlock
                                    title={record().checkName}
                                    code={record().summary}
                                    copyLabel={uiText("copy")}
                                    tailLines={6}
                                  />
                                </If>
                              </View>
                            );
                          }}
                        </Each>
                      </View>
                    )}
                  </Each>
                </View>
              </SmoothScroll>
            </If>
          </View>
        </Disclosure.Content>
      </Disclosure.Root>
    </View>
  );
}
