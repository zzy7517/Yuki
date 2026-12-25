import {
  configuredTiers,
  type TaskBoardSettings,
} from "@yuki/client-contracts";
import { tierName } from "./dispatch";
import type {
  AgentView,
  TaskBugReviewSpec,
  TaskBugReviewView,
  TimelineSection,
  HistoryResult,
  MessageView,
} from "@yuki/client-contracts";
import { View, signal } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  Label,
  Modal,
  SmoothScroll,
  dialogWidth,
  grow,
  row,
} from "../../components";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { ToggleSwitch } from "../../ui";
import { RuntimeButton } from "../settings/agents/runtime";
import { ConversationTimeline } from "../chat/conversation-timeline";

export function reviewerSpec(agent: AgentView): TaskBugReviewSpec {
  return agent.runtimeOnly
    ? {
        enabled: true,
        runtime: agent.runtime,
        ...(agent.model ? { model: agent.model } : {}),
        ...(agent.thinkingLevel ? { thinkingLevel: agent.thinkingLevel } : {}),
      }
    : { enabled: true, assignee: agent.id };
}

export function BugReviewPicker(props: {
  value: TaskBugReviewSpec | undefined;
  onChange: (spec: TaskBugReviewSpec | undefined) => void;
  machineId: string | undefined;
  disabled: boolean;
  phone: boolean;
}) {
  const host = useHost();
  const tiers = () =>
    configuredTiers(
      host.section<TaskBoardSettings>("tasks", "settings")?.dispatchTiers ?? {},
    );
  const selected = signal("");
  const current = () => props.value?.assignee ?? selected();
  return (
    <View
      style={{
        ...row,
        flexWrap: "wrap",
        gap: space[8],
        alignItems: "center",
        minWidth: 0,
      }}
    >
      <ToggleSwitch
        label={uiText("bugReview")}
        checked={!!props.value}
        disabled={props.disabled}
        onChange={(enabled) => {
          selected.set("");
          props.onChange(enabled ? { enabled: true } : undefined);
        }}
      />
      <If when={props.value}>
        <If when={tiers().length > 0 || props.value?.tier}>
          <ActionMenu
            label={uiText("dispatchTiers")}
            value={
              props.value?.tier
                ? tierName(props.value.tier)
                : uiText("dispatchTiers")
            }
            disabled={props.disabled || !props.machineId}
          >
            <ActionItem
              label={uiText("bugReviewDefault")}
              onSelect={() => {
                selected.set("");
                props.onChange({ enabled: true });
              }}
            />
            <Each of={tiers()}>
              {(tier) => (
                <ActionItem
                  label={tierName(tier())}
                  checked={props.value?.tier === tier()}
                  onSelect={() => {
                    selected.set("");
                    props.onChange({ enabled: true, tier: tier() });
                  }}
                />
              )}
            </Each>
          </ActionMenu>
        </If>
        <If when={!current() && !props.value?.tier}>
          <Label variant="small" tone="muted">
            {props.value?.runtime
              ? [
                  props.value.runtime,
                  props.value.model,
                  props.value.thinkingLevel,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : uiText("bugReviewDefault")}
          </Label>
        </If>
        <RuntimeButton
          purpose="worker"
          current={current()}
          disabled={props.disabled || !props.machineId}
          machineId={props.machineId}
          phone={props.phone}
          onSelect={(id) => {
            const agent = host.agent(id);
            if (!agent) return;
            selected.set(id);
            props.onChange(reviewerSpec(agent));
          }}
        />
      </If>
    </View>
  );
}

function ReviewTimeline(props: { id: string; phone: boolean }) {
  const host = useHost();
  const target = () => "conversations." + props.id;
  follow(target);
  const tail = () => host.section<TimelineSection>(target(), "timeline");
  const older = signal<MessageView[]>([]);
  const more = signal<boolean | undefined>(undefined);
  const busy = signal(false);
  const rows = () => [...older(), ...(tail()?.messages ?? [])];
  async function history() {
    if (busy()) return;
    busy.set(true);
    try {
      const page = await host.action(() =>
        host.call<HistoryResult>("conversations", "history", {
          conversationId: props.id,
          beforeSeq: rows()[0]?.seq,
        }),
      );
      if (page && page.conversationId === props.id) {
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
      accessible
      onAccessLost={() => {}}
      rows={rows()}
      additions={new Map()}
      recipients={new Map()}
      members={[]}
      target={target()}
      loaded={!!tail()}
      live={!!tail()}
      noCachedMessages={false}
      hasMessages={!!rows().length}
      hasOlder={more() ?? tail()?.hasMore ?? false}
      paging={busy()}
      phone={props.phone}
      onPageOlder={history}
      writable={false}
      onInsert={() => {}}
      onInsertClose={() => {}}
      insertPanel={() => <View />}
      onTask={() => {}}
      onWidgetDraft={() => {}}
      onQuote={() => {}}
    />
  );
}

// Leave room for the live timeline below the findings.
const dialogHeight = "85%";
const findingsHeight = "35%";

export function BugReviewBadge(props: {
  taskId: string;
  review: TaskBugReviewView;
  phone: boolean;
}) {
  const host = useHost();
  const open = signal(false);
  const busy = signal(false);
  const status = () => {
    const review = props.review;
    switch (review.phase) {
      case "idle":
        return uiText("bugReviewIdle");
      case "cancelled":
        return uiText("bugReviewCancelled");
      case "reviewing":
        return uiText("bugReviewRound", {
          round: review.round,
          max: review.maxRounds,
        });
      case "waiting_fix":
        return uiText("bugReviewRepair");
      case "passed":
        return uiText("bugReviewPassed", { count: review.fixedCount });
      case "escalated":
        return review.warning
          ? uiText("bugReviewCheck")
          : uiText("bugReviewEscalated", {
              count: review.findings.filter((f) => f.severity !== "nit").length,
            });
    }
  };
  async function skip() {
    busy.set(true);
    try {
      await host.action(() =>
        host.call("tasks", "skipBugReview", { taskId: props.taskId }),
      );
    } finally {
      busy.set(false);
    }
  }
  return (
    <View
      style={{ ...row, paddingHorizontal: space[12], paddingBottom: space[4] }}
    >
      <Button
        testID="bug-review-badge"
        size={props.phone ? control.touch : control.md}
        label={status()}
        labelTone={
          props.review.warning || props.review.phase === "escalated"
            ? "warning"
            : props.review.phase === "passed"
              ? "green"
              : "mutedInk"
        }
        expanded={open()}
        onPress={() => open.set(true)}
      />
      <If when={open()}>
        <Modal
          title={status()}
          width={dialogWidth.lg}
          height={props.phone ? "100%" : dialogHeight}
          phone={props.phone}
          onClose={() => open.set(false)}
        >
          <View style={{ ...grow, gap: space[8], padding: space[12] }}>
            <View
              style={{
                ...row,
                alignItems: "center",
                justifyContent: "space-between",
              }}
            >
              <Label>
                {host.agent(props.review.agentId)?.name ?? props.review.agentId}
              </Label>
              <If
                when={
                  host.can("tasks.skipBugReview") &&
                  ["idle", "reviewing", "waiting_fix"].includes(
                    props.review.phase,
                  )
                }
              >
                <Button
                  label={uiText("bugReviewSkip")}
                  busy={busy()}
                  onPress={skip}
                />
              </If>
            </View>
            <SmoothScroll style={{ maxHeight: findingsHeight }}>
              <View style={{ gap: space[8] }}>
                <If when={props.review.warning}>
                  <Label tone="warning">{props.review.warning}</Label>
                </If>
                <If when={props.review.summary}>
                  <Label>{props.review.summary}</Label>
                </If>
                <Each of={props.review.findings} key={(f) => f.id}>
                  {(f) => (
                    <View style={{ gap: space[4] }}>
                      <Label
                        tone={f().severity === "nit" ? "muted" : "warning"}
                      >
                        {[
                          f().severity,
                          f().file + (f().line ? ":" + f().line : ""),
                          f().title,
                        ].join(" · ")}
                      </Label>
                      <Label>{f().evidence}</Label>
                      <If when={f().suggestion}>
                        <Label tone="muted">{f().suggestion}</Label>
                      </If>
                    </View>
                  )}
                </Each>
              </View>
            </SmoothScroll>
            <If when={props.review.conversationId}>
              {(id) => (
                <View style={grow}>
                  <ReviewTimeline id={id()} phone={props.phone} />
                </View>
              )}
            </If>
          </View>
        </Modal>
      </If>
    </View>
  );
}
