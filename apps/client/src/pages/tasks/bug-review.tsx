import type {
  HistoryResult,
  MessageView,
  TaskBugReviewTargetView,
  TaskBugReviewView,
  TimelineSection,
  WorkspacePullRequestView,
} from "@yuki/client-contracts";
import { type JSX, openUrl, signal, View } from "nsh";
import {
  Button,
  colors,
  dialogWidth,
  grow,
  Label,
  Modal,
  row,
  SmoothScroll,
} from "../../components";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { ConversationTimeline } from "../chat/conversation-timeline";
import {
  pullRequestBadge,
  type PullRequestBadgePresentation,
} from "../chat/workspace-policy";
import { chatGutter } from "./reading-column";

function ReviewTimeline(props: { id: string; phone: boolean }): JSX.Element {
  const host = useHost();
  const target = (): string => `conversations.${props.id}`;
  follow(target);
  const tail = (): TimelineSection | undefined =>
    host.section<TimelineSection>(target(), "timeline");
  const older = signal<MessageView[]>([]);
  const more = signal<boolean | undefined>(undefined);
  const busy = signal(false);
  const rows = (): MessageView[] => [...older(), ...(tail()?.messages ?? [])];
  async function history(): Promise<void> {
    if (busy()) {
      return;
    }
    busy.set(true);
    try {
      const page = await host.action(() =>
        host.call<HistoryResult>("conversations", "history", {
          conversationId: props.id,
          beforeSeq: rows()[0]?.seq,
        }),
      );
      if (page !== undefined && page.conversationId === props.id) {
        older.update((list) => [...page.messages, ...list]);
        more.set(page.hasMore);
      }
    } finally {
      busy.set(false);
    }
  }
  return (
    <ConversationTimeline
      readOnly
      title={uiText("bugReview")}
      messages={{ rows: rows() }}
      target={target()}
      loaded={tail() !== undefined}
      live={tail() !== undefined}
      history={{
        hasOlder: (): boolean => more() ?? tail()?.hasMore ?? false,
        paging: busy,
        pageOlder: history,
      }}
      phone={props.phone}
    />
  );
}

// Leave room for the live timeline below the findings in the legacy modal.
const dialogHeight = "85%";
const findingsHeight = "35%";
const subtaskFindingsMaxHeight = 160;

function reviewStatusText(review: TaskBugReviewView): string {
  if (review.phase === "idle") {
    return uiText("bugReviewIdle");
  }
  if (review.phase === "cancelled") {
    return uiText("bugReviewCancelled");
  }
  if (review.phase === "reviewing") {
    return uiText("bugReviewRound", {
      round: review.round,
      max: review.maxRounds,
    });
  }
  if (review.phase === "waiting_fix") {
    return uiText("bugReviewRepair");
  }
  if (review.phase === "passed") {
    return uiText("bugReviewPassed", { count: review.fixedCount });
  }
  return review.warning !== null && review.warning !== ""
    ? uiText("bugReviewCheck")
    : uiText("bugReviewEscalated", {
        count: review.findings.filter((f) => f.severity !== "nit").length,
      });
}

function reviewTone(
  review: TaskBugReviewView,
): "warning" | "green" | "blue" | "mutedInk" {
  if (
    (review.warning !== null && review.warning !== "") ||
    review.phase === "escalated"
  ) {
    return "warning";
  }
  if (review.phase === "passed") {
    return "green";
  }
  if (review.phase === "reviewing") {
    return "blue";
  }
  return "mutedInk";
}

function reviewIcon(review: TaskBugReviewView): "check" | "warning" | "tasks" {
  if (
    (review.warning !== null && review.warning !== "") ||
    review.phase === "escalated"
  ) {
    return "warning";
  }
  if (review.phase === "passed") {
    return "check";
  }
  return "tasks";
}

function canSkipReview(phase: TaskBugReviewView["phase"]): boolean {
  return phase === "idle" || phase === "reviewing" || phase === "waiting_fix";
}

function ReviewFindingsList(props: { review: TaskBugReviewView }): JSX.Element {
  return (
    <View style={{ gap: space[8] }}>
      <If when={props.review.warning !== null && props.review.warning !== ""}>
        <Label variant="small" tone="warning">
          {props.review.warning ?? ""}
        </Label>
      </If>
      <If when={props.review.summary !== null && props.review.summary !== ""}>
        <Label variant="small">{props.review.summary ?? ""}</Label>
      </If>
      <Each of={props.review.findings} key={(f) => f.id}>
        {(f) => (
          <View style={{ gap: space[4] }}>
            <Label
              variant="small"
              tone={f().severity === "nit" ? "muted" : "warning"}
            >
              {[
                f().severity,
                f().file +
                  (f().line !== undefined ? `:${String(f().line)}` : ""),
                f().title,
              ].join(" · ")}
            </Label>
            <Label variant="small">{f().evidence}</Label>
            <If when={f().suggestion !== undefined && f().suggestion !== ""}>
              <Label variant="small" tone="muted">
                {f().suggestion ?? ""}
              </Label>
            </If>
          </View>
        )}
      </Each>
    </View>
  );
}

/**
 * Restrained Tone UI status capsules docked at the top-right above the task composer:
 * - Associated read-only PR status badge (shared from workspace PR state, opens PR on click)
 * - Associated Bug Review subtask capsule (navigates directly to the review subtask page,
 *   or opens the read-only modal for legacy attached-run records)
 * Hidden completely when neither a PR nor a Bug Review exists.
 */
export function TaskComposerStatusStrip(props: {
  taskId: string;
  review: TaskBugReviewView | undefined;
  pr: WorkspacePullRequestView | null;
  phone: boolean;
  standalone?: boolean;
  onOpenTask: (taskId: string) => void;
}): JSX.Element {
  const host = useHost();
  const open = signal(false);
  const busy = signal(false);
  const pillSize = (): number => (props.phone ? control.touch : control.sm);
  const prPresentation = (): PullRequestBadgePresentation | null =>
    pullRequestBadge(props.pr, "composer-pr");

  async function skip(): Promise<void> {
    busy.set(true);
    try {
      await host.action(async () => {
        await host.call("tasks", "skipBugReview", { taskId: props.taskId });
      });
    } finally {
      busy.set(false);
    }
  }

  return (
    <If when={props.pr !== null || props.review !== undefined}>
      <View
        testID="composer-status-strip"
        style={{
          ...row,
          justifyContent: "flex-end",
          alignItems: "center",
          flexWrap: "wrap",
          gap: space[8],
          ...(props.standalone === true
            ? {
                flexShrink: 0,
                paddingHorizontal: props.phone ? space[12] : chatGutter,
                paddingTop: space[8],
              }
            : {}),
        }}
      >
        <If when={prPresentation()}>
          {(meta) => (
            <View testID="composer-pr-link" style={{ flexShrink: 0 }}>
              <Button
                testID="composer-pr-badge"
                label={meta().label}
                accessibilityLabel={meta().fullLabel}
                tooltip={meta().fullLabel}
                icon={meta().icon}
                iconTestID={meta().iconTestID}
                tone="plain"
                size={pillSize()}
                iconSize={icon.sm}
                labelVariant="caption"
                labelWeight={weight.medium}
                labelTone={meta().tone}
                onPress={() => {
                  const url = meta().url;
                  if (url.startsWith("https://") || url.startsWith("http://")) {
                    void openUrl(url);
                  }
                }}
              />
            </View>
          )}
        </If>
        <If when={props.review}>
          {(review) => {
            const status = (): string => reviewStatusText(review());
            const reviewerName = (): string =>
              host.agent(review().agentId)?.name ?? review().agentId;
            const reviewTooltip = (): string => {
              const num = review().reviewTaskNumber;
              return num !== undefined && num !== null
                ? `#${String(num)} · ${reviewerName()} · ${status()}`
                : `${reviewerName()} · ${status()}`;
            };
            const hasSubtask = (): boolean => {
              const id = review().reviewTaskId;
              return id !== undefined && id !== null && id !== "";
            };
            return (
              <>
                <Button
                  testID="bug-review-badge"
                  tone="plain"
                  size={pillSize()}
                  icon={reviewIcon(review())}
                  iconSize={icon.sm}
                  label={status()}
                  tooltip={reviewTooltip()}
                  labelVariant="caption"
                  labelWeight={weight.medium}
                  labelTone={reviewTone(review())}
                  expanded={!hasSubtask() && open()}
                  onPress={() => {
                    const subtaskId = review().reviewTaskId;
                    if (
                      subtaskId !== undefined &&
                      subtaskId !== null &&
                      subtaskId !== ""
                    ) {
                      props.onOpenTask(subtaskId);
                    } else {
                      open.set(true);
                    }
                  }}
                />
                <If when={!hasSubtask() && open()}>
                  <Modal
                    title={status()}
                    width={dialogWidth.lg}
                    height={props.phone ? "100%" : dialogHeight}
                    phone={props.phone}
                    onClose={() => {
                      open.set(false);
                    }}
                  >
                    <View
                      style={{ ...grow, gap: space[8], padding: space[12] }}
                    >
                      <View
                        style={{
                          ...row,
                          alignItems: "center",
                          justifyContent: "space-between",
                        }}
                      >
                        <Label>{reviewerName()}</Label>
                        <If
                          when={
                            host.can("tasks.skipBugReview") &&
                            canSkipReview(review().phase)
                          }
                        >
                          <Button
                            label={uiText("bugReviewSkip")}
                            busy={busy()}
                            onPress={() => void skip()}
                          />
                        </If>
                      </View>
                      <SmoothScroll style={{ maxHeight: findingsHeight }}>
                        <ReviewFindingsList review={review()} />
                      </SmoothScroll>
                      <If when={review().conversationId}>
                        {(id) => (
                          <View style={grow}>
                            <ReviewTimeline id={id()} phone={props.phone} />
                          </View>
                        )}
                      </If>
                    </View>
                  </Modal>
                </If>
              </>
            );
          }}
        </If>
      </View>
    </If>
  );
}

/**
 * Read-only footer shown on a Bug Review subtask's own task page:
 * links back to the parent task, summarizes findings, and offers Skip while active.
 */
export function BugReviewSubtaskBar(props: {
  target: TaskBugReviewTargetView;
  phone: boolean;
  onOpenTask: (taskId: string) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const busy = signal(false);
  const review = (): TaskBugReviewView => props.target.review;
  const hasDetails = (): boolean =>
    (review().warning !== null && review().warning !== "") ||
    (review().summary !== null && review().summary !== "") ||
    review().findings.length > 0;

  async function skip(): Promise<void> {
    busy.set(true);
    try {
      await host.action(async () => {
        await host.call("tasks", "skipBugReview", {
          taskId: props.target.taskId,
        });
      });
    } finally {
      busy.set(false);
    }
  }

  return (
    <View
      testID="bug-review-subtask-bar"
      style={{
        flexShrink: 0,
        paddingHorizontal: props.phone ? space[12] : chatGutter,
        paddingVertical: space[8],
        backgroundColor: c().canvas,
      }}
    >
      <View
        style={{
          borderWidth: border.hair,
          borderColor: c().border,
          borderRadius: radius.lg,
          backgroundColor: c().surface,
          padding: space[12],
          gap: space[8],
        }}
      >
        <View
          style={{
            ...row,
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: space[8],
          }}
        >
          <View
            style={{
              ...row,
              alignItems: "center",
              flexWrap: "wrap",
              gap: space[8],
              flex: 1,
              minWidth: 0,
            }}
          >
            <Button
              testID="bug-review-parent-link"
              tone="ghost"
              icon="back"
              iconSize={icon.sm}
              size={props.phone ? control.touch : control.sm}
              labelVariant="caption"
              labelWeight={weight.medium}
              label={uiText("openParentTask", { via: props.target.number })}
              onPress={() => {
                props.onOpenTask(props.target.taskId);
              }}
            />
            <Label
              variant="caption"
              weight={weight.medium}
              tone={reviewTone(review())}
            >
              {reviewStatusText(review())}
            </Label>
          </View>
          <If
            when={
              host.can("tasks.skipBugReview") && canSkipReview(review().phase)
            }
          >
            <Button
              testID="bug-review-skip-button"
              size={props.phone ? control.touch : control.sm}
              labelVariant="caption"
              label={uiText("bugReviewSkip")}
              busy={busy()}
              onPress={() => void skip()}
            />
          </If>
        </View>
        <If when={hasDetails()}>
          <SmoothScroll style={{ maxHeight: subtaskFindingsMaxHeight }}>
            <ReviewFindingsList review={review()} />
          </SmoothScroll>
        </If>
      </View>
    </View>
  );
}
