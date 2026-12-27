/**
 * Read-only central tab view for a single runtime-native subagent.
 *
 * Strictly display-only: never renders a composer/input or stop button, never creates
 * sessions, and never forwards user input to the parent thread. Fetches the bounded
 * public snapshot on demand (`sessions.nativeChildDetail`), subscribes to its paced
 * wire stream target while mounted, projects `round` and `steps` into standard
 * read-only `MessageView[]` (`data.process` / `data.activity`), and renders through
 * the unified `ConversationTimeline` + `Message` stack.
 */
import type {
  MessageView,
  NativeChildDetail,
  NativeChildDetailMeta,
  NativeChildStep,
  NativeChildTruncationReason,
  NativeChildView,
  ProcessStep,
  ToolActivity,
  ViewCore,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  signal,
  untracked,
  View,
  type JSX,
} from "nsh";

import { EmptyState } from "../../components/empty-state";
import { Spinner } from "../../ui/spinner";
import { LinearStatusIcon } from "../../components/status-dot";

import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { logProblem, problemText } from "../../services/problem-text";
import {
  Badge,
  Callout,
  Button,
  Caption,
  colors,
  grow,
  Label,
  row,
  Screen,
  control,
  icon,
  space,
  weight,
} from "../../ui";
import type {
  CenterSubagentTab,
  CenterTabsController,
} from "./center-tabs-state";
import {
  effectiveNativeChildStatus,
  nativeChildStatusKind,
  nativeChildStatusLabel,
  nativeChildStatusTone,
} from "../../services/native-child-status";
import {
  ConversationOutline,
  createConversationOutline,
} from "./conversation-outline";
import { useChatColumn } from "../tasks/reading-column";
import { ConversationTimeline } from "./conversation-timeline";
import type { OpenReference } from "./workspace-links";

export interface KeyedNativeChildStep {
  readonly key: string;
  readonly step: NativeChildStep;
}

/**
 * Assign stable list keys to native child steps so streaming `text_delta` updates
 * (which advance `step.seq`) preserve identity across updates.
 */
export function keyedNativeChildSteps(
  steps: readonly NativeChildStep[],
): readonly KeyedNativeChildStep[] {
  const textOrdinals = new Map<number, number>();
  return steps.map((step) => {
    if (step.kind === "tool") {
      return { key: `tool:${step.round}:${step.callId}`, step };
    }
    if (step.kind === "text") {
      const ordinal = textOrdinals.get(step.round) ?? 0;
      textOrdinals.set(step.round, ordinal + 1);
      return { key: `text:${step.round}:${ordinal}`, step };
    }
    return { key: `status:${step.round}:${step.seq}`, step };
  });
}

/**
 * Project a read-only `NativeChildDetail` (`child` + `steps`) into standard read-only
 * `MessageView[]` grouped by `round`, reusing `data.process` and `data.activity` so
 * `ConversationTimeline` + `Message` handle collapsible tool cards, Markdown, code copy,
 * and workspace file link jumps without a duplicate rendering shell.
 */
export function projectNativeChildMessages(input: {
  sessionId: string;
  childKey: string;
  child?: NativeChildView | undefined;
  steps: readonly NativeChildStep[];
  fallbackName: string;
}): MessageView[] {
  const { sessionId, childKey, child, steps, fallbackName } = input;
  const conversationId = `subagent:${sessionId}:${childKey}`;
  const senderName = (child?.name ?? fallbackName).trim() || childKey;

  const summaryMessage = (
    seq: number,
    fallbackAt: number,
    skipSummary = false,
  ): MessageView | undefined => {
    const parts: string[] = [];
    const trimmedSummary = child?.summary?.trim();
    if (!skipSummary && trimmedSummary !== undefined && trimmedSummary !== "") {
      parts.push(trimmedSummary);
    }
    const output = child?.output?.trim() ?? "";
    if (output !== "" && output !== trimmedSummary) {
      parts.push(output);
    }
    if (parts.length === 0) {
      return undefined;
    }
    const at = child?.startedAt ?? fallbackAt;
    return {
      id: `${conversationId}:summary`,
      conversationId,
      seq,
      revision: 0,
      author: "agent",
      agentId: null,
      kind: "message",
      text: parts.join("\n\n"),
      thinking: "",
      mentions: [],
      status: child?.status === "failed" ? "failed" : "done",
      replyToId: null,
      rootMessageId: null,
      data: {
        nativeChild: true,
        senderName,
      },
      createdAt: at,
      updatedAt: child?.updatedAt ?? at,
    };
  };

  if (steps.length === 0) {
    const only = summaryMessage(1, 0);
    return only ? [only] : [];
  }

  // Group steps by round while preserving chronological round order.
  const groups: { round: number; items: NativeChildStep[] }[] = [];
  const byRound = new Map<number, NativeChildStep[]>();
  for (const step of steps) {
    let bucket = byRound.get(step.round);
    if (!bucket) {
      bucket = [];
      byRound.set(step.round, bucket);
      groups.push({ round: step.round, items: bucket });
    }
    bucket.push(step);
  }

  const totalRounds = Math.max(child?.rounds ?? 1, groups.length);
  const rows: MessageView[] = [];
  let seq = 1;

  // Preserve the initial task summary for summary_only children whose only
  // recorded steps are lifecycle status transitions (e.g. stopped/failed).
  const hasWorkSteps = steps.some(
    (step) => step.kind === "text" || step.kind === "tool",
  );
  if (!hasWorkSteps) {
    const trimmedSummary = child?.summary?.trim();
    const duplicatedInStatus =
      trimmedSummary !== undefined &&
      steps.some(
        (step) =>
          step.kind === "status" && step.summary?.trim() === trimmedSummary,
      );
    const preserved = summaryMessage(
      seq,
      steps[0]?.at ?? 0,
      duplicatedInStatus,
    );
    if (preserved) {
      seq += 1;
      rows.push(preserved);
    }
  }

  for (const group of groups) {
    const firstAt = group.items[0]?.at ?? child?.startedAt ?? 0;
    const lastAt = group.items.at(-1)?.at ?? firstAt;

    if (totalRounds > 1) {
      rows.push({
        id: `${conversationId}:round:${group.round}:divider`,
        conversationId,
        seq: seq++,
        revision: 0,
        author: "system",
        agentId: null,
        kind: "system",
        text: uiText("centerSubagentRound", { round: group.round }),
        thinking: "",
        mentions: [],
        status: "done",
        replyToId: null,
        rootMessageId: null,
        data: {
          nativeChild: true,
          nativeChildRound: group.round,
        },
        createdAt: firstAt,
        updatedAt: firstAt,
      });
    }

    const process: ProcessStep[] = [];
    const activity: ToolActivity[] = [];
    const statusNotes: Extract<NativeChildStep, { kind: "status" }>[] = [];

    for (const step of group.items) {
      if (step.kind === "tool") {
        const id = `${step.round}:${step.callId}`;
        activity.push({
          id,
          name: step.name,
          status: step.status as ToolActivity["status"],
          input: step.input,
          ...(step.output === undefined ? {} : { output: step.output }),
          ...(step.exitCode !== undefined || step.outputTruncated === true
            ? {
                details: {
                  ...(step.exitCode === undefined
                    ? {}
                    : { exitCode: step.exitCode }),
                  ...(step.outputTruncated === true
                    ? { outputTruncated: true }
                    : {}),
                },
              }
            : {}),
        });
        process.push({ type: "tool", id });
      } else if (step.kind === "text") {
        const text =
          step.truncated === true
            ? `${step.text}\n\n${uiText("centerSubagentStepTruncated")}`
            : step.text;
        process.push({ type: "text", text });
      } else {
        statusNotes.push(step);
      }
    }

    if (process.length > 0 || activity.length > 0) {
      // Collect trailing text steps after the final tool call as the round's primary answer.
      let tailStart = process.length;
      while (tailStart > 0 && process[tailStart - 1]?.type === "text") {
        tailStart -= 1;
      }
      const trailingText = process
        .slice(tailStart)
        .flatMap((entry) => (entry.type === "text" ? [entry.text] : []))
        .join("\n\n");
      const failedStatus = statusNotes.findLast(
        (note) => note.status === "failed",
      );
      const isFailedWithoutAnswer =
        Boolean(failedStatus) && trailingText.trim() === "";

      rows.push({
        id: `${conversationId}:round:${group.round}`,
        conversationId,
        seq: seq++,
        revision: 0,
        author: "agent",
        agentId: null,
        kind: "message",
        text: isFailedWithoutAnswer
          ? (failedStatus?.summary ?? "")
          : trailingText,
        thinking: "",
        mentions: [],
        status: isFailedWithoutAnswer ? "failed" : "done",
        replyToId: null,
        rootMessageId: null,
        data: {
          nativeChild: true,
          senderName,
          process,
          activity,
        },
        createdAt: firstAt,
        updatedAt: lastAt,
      });
    }

    for (const note of statusNotes) {
      const label = [nativeChildStatusLabel(note.status), note.summary]
        .filter(Boolean)
        .join(" · ");
      if (!label) {
        continue;
      }
      rows.push({
        id: `${conversationId}:status:${note.round}:${note.seq}`,
        conversationId,
        seq: seq++,
        revision: 0,
        author: "system",
        agentId: null,
        kind: "system",
        text: label,
        thinking: "",
        mentions: [],
        status: "done",
        replyToId: null,
        rootMessageId: null,
        data: {
          nativeChild: true,
          nativeChildStatus: note.status,
        },
        createdAt: note.at,
        updatedAt: note.at,
      });
    }
  }

  return rows;
}

function truncationMessages(
  reasons: readonly NativeChildTruncationReason[],
): string[] {
  const list: string[] = [];
  if (reasons.includes("session_gap")) {
    list.push(uiText("centerSubagentSessionGap"));
  }
  if (reasons.includes("prefix_evicted")) {
    list.push(uiText("centerSubagentPrefixEvicted"));
  }
  if (reasons.includes("step_limit") || reasons.includes("size_limit")) {
    list.push(uiText("centerSubagentTruncated"));
  }
  return list;
}

export function CenterSubagentTabView(props: {
  tab: CenterSubagentTab;
  controller: CenterTabsController;
  active: () => boolean;
  onOpenFile?: () => OpenReference | undefined;
  onOpenFileInCenter?: () => OpenReference | undefined;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const layout = Screen();
  const outline = createConversationOutline();
  const column = useChatColumn(layout, outline.visible);
  const phone = (): boolean => layout() === "phone";
  const loading = signal(true);
  const problem = signal("");
  const snapshot = signal<NativeChildDetail | undefined>();
  const streamTarget = signal<string | undefined>();
  let requests = 0;

  const online = (): boolean => host.state().status === "open";
  const supported = (): boolean => host.can("sessions.nativeChildDetail");

  function load(): void {
    if (!supported()) {
      loading.set(false);
      return;
    }
    const mine = ++requests;
    if (!untracked(snapshot)) {
      loading.set(true);
    }
    problem.set("");
    void host
      .call("sessions", "nativeChildDetail", {
        session: props.tab.sessionId,
        childKey: props.tab.childKey,
        ...(props.tab.taskId === undefined ? {} : { taskId: props.tab.taskId }),
        ...(props.tab.conversationId === undefined
          ? {}
          : { conversationId: props.tab.conversationId }),
      })
      .then((detail) => {
        if (mine !== requests) {
          return;
        }
        snapshot.set(detail);
        streamTarget.set(detail.streamTarget);
        loading.set(false);
      })
      .catch((error: unknown) => {
        if (mine !== requests) {
          return;
        }
        logProblem(error);
        problem.set(problemText(error));
        loading.set(false);
      });
  }

  // Subscribe to the paced stream target while mounted; closing the tab unsubscribes immediately.
  follow(() => streamTarget());

  let wasReady = false;
  effect(() => {
    const ready = online() && supported();
    if (ready && !wasReady) {
      untracked(() => {
        load();
      });
    }
    wasReady = ready;
  });

  cleanup(() => {
    requests += 1;
  });

  const sessionChildren = computed(
    () =>
      host.section<NativeChildView[]>(
        `sessions.${props.tab.sessionId}`,
        "nativeChildren",
      ) ?? [],
  );

  const liveMeta = computed(() => {
    const target = streamTarget();
    return target !== undefined && target !== ""
      ? host.section<NativeChildDetailMeta>(target, "meta")
      : undefined;
  });

  const liveSteps = computed(() => {
    const target = streamTarget();
    if (target === undefined || target === "") {
      return undefined;
    }
    const committed = host.section<NativeChildStep[]>(target, "committed");
    const tail = host.section<NativeChildStep[]>(target, "tail");
    if (committed === undefined && tail === undefined) {
      return undefined;
    }
    return [...(committed ?? []), ...(tail ?? [])];
  });

  const currentMeta = computed(() => {
    const snap = snapshot();
    const streamed = liveMeta();
    if (streamed && (!snap || streamed.seq >= snap.seq)) {
      return streamed;
    }
    return snap;
  });

  const sessionCore = computed(() =>
    host.section<ViewCore>(`sessions.${props.tab.sessionId}`, "core"),
  );

  const rawChild = computed<NativeChildView | undefined>(() => {
    const metaChild = currentMeta()?.child;
    if (metaChild) {
      return metaChild;
    }
    return sessionChildren().find((item) => item.id === props.tab.childKey);
  });

  const child = computed<NativeChildView | undefined>(() => {
    const item = rawChild();
    if (!item) {
      return undefined;
    }
    const parentRunning =
      currentMeta()?.live === false ? false : sessionCore()?.running;
    const status = effectiveNativeChildStatus(item, parentRunning);
    return status === item.status ? item : { ...item, status };
  });

  const steps = computed<NativeChildStep[]>(() => {
    const snap = snapshot();
    const streamed = liveMeta();
    const streamedSteps = liveSteps();
    if (streamed && streamedSteps && (!snap || streamed.seq >= snap.seq)) {
      return streamedSteps;
    }
    return snap?.steps ?? [];
  });

  const projectedMessages = computed(() =>
    projectNativeChildMessages({
      sessionId: props.tab.sessionId,
      childKey: props.tab.childKey,
      child: child(),
      steps: steps(),
      fallbackName: props.tab.name,
    }),
  );

  const isLive = (): boolean => currentMeta()?.live === true;
  const reasons = computed<NativeChildTruncationReason[]>(() => {
    const metaReasons = currentMeta()?.truncationReasons;
    if (metaReasons && metaReasons.length > 0) {
      return metaReasons;
    }
    return child()?.truncationReasons ?? [];
  });

  const parentChild = computed(() => {
    const parentId = child()?.parentId;
    if (parentId === undefined || parentId === "") {
      return undefined;
    }
    return sessionChildren().find((item) => item.id === parentId);
  });

  const nestedChildren = computed(() =>
    sessionChildren().filter((item) => item.parentId === props.tab.childKey),
  );

  const metaLine = computed(() => {
    const item = child();
    if (!item) {
      return "";
    }
    const parts = [
      nativeChildStatusLabel(item.status),
      item.background === true ? uiText("centerSubagentBackground") : "",
      item.model ?? "",
      item.runtime ?? "",
      (item.rounds ?? 1) > 1
        ? uiText("centerSubagentRounds", { count: item.rounds ?? 1 })
        : "",
    ];
    return parts.filter(Boolean).join(" · ");
  });

  const capabilityNotice = computed(() => {
    const item = child();
    if (!item) {
      return "";
    }
    if (item.noTerminalEvent === true) {
      return uiText("centerSubagentNoTerminalEvent");
    }
    if (item.capability === "summary_only") {
      return uiText("centerSubagentSummaryOnly");
    }
    return "";
  });

  const notices = computed(() => {
    const list: { tone: "warning" | "info"; title: string }[] = [];
    if (!online()) {
      list.push({ tone: "warning", title: uiText("centerSubagentOffline") });
    }
    const cap = capabilityNotice();
    if (cap) {
      list.push({ tone: "info", title: cap });
    }
    for (const msg of truncationMessages(reasons())) {
      list.push({ tone: "warning", title: msg });
    }
    return list;
  });

  return (
    <View
      testID={`center-subagent-view-${props.tab.childKey}`}
      style={{ ...grow, minHeight: 0, backgroundColor: c().canvas }}
    >
      <If
        when={supported()}
        else={
          <EmptyState
            size="page"
            width="narrow"
            status="empty"
            loading={null}
            error={null}
            empty={{ title: uiText("centerSubagentUnsupported") }}
          />
        }
      >
        <View style={{ ...grow, minHeight: 0 }}>
          {/* Read-only subagent source header strip */}
          <View
            testID="center-subagent-header"
            style={{
              ...row,
              alignItems: "center",
              flexWrap: "wrap",
              gap: space[8],
              paddingHorizontal: space[16],
              paddingVertical: space[8],
              borderBottomWidth: 1,
              borderColor: c().border,
              backgroundColor: c().surface,
              flexShrink: 0,
            }}
          >
            <If when={child()}>
              {(item) => (
                <LinearStatusIcon
                  kind={nativeChildStatusKind(item().status)}
                  color={c()[nativeChildStatusTone(item().status)]}
                  size={icon.md}
                />
              )}
            </If>
            <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
              <View style={{ ...row, alignItems: "center", gap: space[8] }}>
                <Label
                  variant="small"
                  weight={weight.strong}
                  lines={1}
                  style={{ flexShrink: 1, minWidth: 0 }}
                >
                  {child()?.name ?? props.tab.name}
                </Label>
                <Badge
                  size="caption"
                  label={uiText("centerSubagentReadOnly")}
                  textTone="mutedInk"
                />
                <If when={currentMeta()}>
                  <Badge
                    size="caption"
                    label={uiText(
                      isLive() ? "centerSubagentLive" : "centerSubagentHistory",
                    )}
                    textTone={isLive() ? "blue" : "muted"}
                  />
                </If>
              </View>
              <If when={metaLine()}>
                {(line) => (
                  <Label variant="caption" tone="muted" lines={1}>
                    {line()}
                  </Label>
                )}
              </If>
            </View>
            <If when={parentChild()}>
              {(parent) => (
                <Button
                  label={uiText("centerSubagentParentLink", {
                    name: parent().name,
                  })}
                  icon="gitBranch"
                  iconSize={icon.sm}
                  tone="ghost"
                  size={control.sm}
                  labelVariant="caption"
                  onPress={() => {
                    props.controller.openSubagent({
                      sessionId: props.tab.sessionId,
                      childKey: parent().id,
                      name: parent().name,
                      taskId: props.tab.taskId,
                      conversationId: props.tab.conversationId,
                    });
                  }}
                />
              )}
            </If>
          </View>

          {/* Read-only source / capability / truncation notices */}
          <If when={notices().length > 0}>
            <View
              testID="center-subagent-notices"
              style={{
                paddingHorizontal: space[16],
                paddingTop: space[8],
                gap: space[8],
                flexShrink: 0,
              }}
            >
              <Each of={notices()} key={(entry) => entry.title}>
                {(entry) => (
                  <Callout tone={entry().tone} title={entry().title} />
                )}
              </Each>
            </View>
          </If>

          {/* Unified read-only ConversationTimeline + Message */}
          <If
            when={!loading() || Boolean(snapshot())}
            else={
              <EmptyState
                size="page"
                width="narrow"
                status="loading"
                loading={
                  <View
                    style={{
                      ...row,
                      alignItems: "center",
                      justifyContent: "center",
                      gap: space[8],
                      paddingVertical: space[24],
                    }}
                  >
                    <Spinner size={icon.md} tone="muted" />
                    <Label variant="small" tone="muted">
                      {uiText("centerSubagentLoading")}
                    </Label>
                  </View>
                }
                error={null}
                empty={{ title: uiText("centerSubagentEmpty") }}
              />
            }
          >
            <If
              when={!problem() || Boolean(snapshot())}
              else={
                <EmptyState
                  size="page"
                  width="narrow"
                  status="error"
                  loading={null}
                  error={{
                    title: uiText("centerSubagentFailed"),
                    description: problem(),
                    retry: () => {
                      load();
                    },
                  }}
                  empty={{ title: uiText("centerSubagentEmpty") }}
                />
              }
            >
              <View style={{ ...grow, minHeight: 0 }}>
                <View
                  testID="center-subagent-timeline"
                  style={{ ...grow, minHeight: 0, ...column().style }}
                >
                  <ConversationTimeline
                    outline={outline}
                    readOnly
                    title={child()?.name ?? props.tab.name}
                    messages={{ rows: projectedMessages() }}
                    target={streamTarget() ?? `sessions.${props.tab.sessionId}`}
                    loaded
                    live={isLive()}
                    phone={phone()}
                    onOpenFile={
                      props.onOpenFileInCenter?.() ?? props.onOpenFile?.()
                    }
                    onOpenFileInCenter={props.onOpenFileInCenter?.()}
                    emptyTitle={uiText(
                      child()?.status === "running"
                        ? "centerSubagentWaiting"
                        : "centerSubagentEmpty",
                    )}
                  />
                </View>
                <If when={column().rail}>
                  <ConversationOutline outline={outline} />
                </If>
              </View>
            </If>
          </If>

          <If when={nestedChildren().length > 0}>
            <View
              style={{
                gap: space[4],
                paddingHorizontal: space[16],
                paddingVertical: space[8],
                borderTopWidth: 1,
                borderColor: c().border,
                backgroundColor: c().surface,
                flexShrink: 0,
              }}
            >
              <Caption text={uiText("centerSubagentChildrenHeading")} />
              <View style={{ ...row, flexWrap: "wrap", gap: space[4] }}>
                <Each of={nestedChildren()} key={(item) => item.id}>
                  {(item) => (
                    <Button
                      label={item().name}
                      icon="gitBranch"
                      iconSize={icon.sm}
                      tone="plain"
                      size={control.sm}
                      labelVariant="caption"
                      onPress={() => {
                        props.controller.openSubagent({
                          sessionId: props.tab.sessionId,
                          childKey: item().id,
                          name: item().name,
                          taskId: props.tab.taskId,
                          conversationId: props.tab.conversationId,
                        });
                      }}
                    />
                  )}
                </Each>
              </View>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
