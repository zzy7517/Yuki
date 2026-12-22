/**
 * Read-only central tab view for a single runtime-native subagent.
 *
 * Strictly display-only: never renders a composer/input or stop button, never creates
 * temporary sessions, and never forwards user input to the parent thread. Fetches the
 * bounded public snapshot on demand (`sessions.nativeChildDetail`), subscribes to its
 * paced wire stream target while mounted, and unsubscribes immediately on tab close.
 */
import type {
  NativeChildDetail,
  NativeChildDetailMeta,
  NativeChildStep,
  NativeChildTruncationReason,
  NativeChildView,
  ToolBlock,
} from "@yuki/client-contracts";
import { cleanup, computed, effect, signal, untracked, View } from "nsh";
import {
  Button,
  Caption,
  colors,
  grow,
  Label,
  Markdown,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { Spinner } from "../../components/spinner";
import { StatusDot } from "../../components/status-dot";
import { border, control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { logProblem, problemText } from "../../services/problem-text";
import { Badge, Callout } from "../../ui";
import type {
  CenterSubagentTab,
  CenterTabsController,
} from "./center-tabs-state";
import { ToolCallCard } from "./run/tool-trace-step";

const STATUS_KEYS = {
  running: "centerSubagentStatusRunning",
  pending: "centerSubagentStatusPending",
  paused: "centerSubagentStatusPaused",
  completed: "centerSubagentStatusCompleted",
  failed: "centerSubagentStatusFailed",
  stopped: "centerSubagentStatusStopped",
} as const;

function toolBlockOf(
  step: Extract<NativeChildStep, { kind: "tool" }>,
): ToolBlock {
  return {
    type: "tool",
    id: `${step.round}:${step.callId}`,
    name: step.name,
    status: step.status,
    input: step.input,
    ...(step.output === undefined ? {} : { output: step.output }),
    ...(step.exitCode !== undefined || step.outputTruncated
      ? {
          details: {
            ...(step.exitCode === undefined ? {} : { exitCode: step.exitCode }),
            ...(step.outputTruncated ? { outputTruncated: true } : {}),
          },
        }
      : {}),
  };
}

export interface KeyedNativeChildStep {
  readonly key: string;
  readonly step: NativeChildStep;
}

/**
 * Assign stable list keys to native child steps so streaming `text_delta` updates
 * (which advance `step.seq`) update `<Markdown>` in place instead of remounting it.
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
}) {
  const host = useHost();
  const c = colors();
  const loading = signal(true);
  const problem = signal("");
  const snapshot = signal<NativeChildDetail | undefined>(undefined);
  const streamTarget = signal<string | undefined>(undefined);
  /** Preserved across tab switches because CenterTabBody hides inactive tabs with display:"none". */
  const expandedTools = signal<Record<string, boolean>>({});
  let requests = 0;

  const online = () => host.state().status === "open";
  const supported = () => host.can("sessions.nativeChildDetail");

  function load() {
    if (!supported()) {
      loading.set(false);
      return;
    }
    const mine = ++requests;
    if (!untracked(snapshot)) loading.set(true);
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
        if (mine !== requests) return;
        snapshot.set(detail);
        streamTarget.set(detail.streamTarget);
        loading.set(false);
      })
      .catch((error: unknown) => {
        if (mine !== requests) return;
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
    if (ready && !wasReady) untracked(() => load());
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
    return target
      ? host.section<NativeChildDetailMeta>(target, "meta")
      : undefined;
  });

  const liveSteps = computed(() => {
    const target = streamTarget();
    if (!target) return undefined;
    const committed = host.section<NativeChildStep[]>(target, "committed");
    const tail = host.section<NativeChildStep[]>(target, "tail");
    if (committed === undefined && tail === undefined) return undefined;
    return [...(committed ?? []), ...(tail ?? [])];
  });

  const currentMeta = computed(() => {
    const snap = snapshot();
    const streamed = liveMeta();
    if (streamed && (!snap || streamed.seq >= snap.seq)) return streamed;
    return snap;
  });

  const child = computed<NativeChildView | undefined>(() => {
    const metaChild = currentMeta()?.child;
    if (metaChild) return metaChild;
    return sessionChildren().find((item) => item.id === props.tab.childKey);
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

  const keyedSteps = computed(() => keyedNativeChildSteps(steps()));

  const isLive = () => currentMeta()?.live === true;
  const reasons = computed<NativeChildTruncationReason[]>(() => {
    const metaReasons = currentMeta()?.truncationReasons;
    if (metaReasons && metaReasons.length > 0) return metaReasons;
    return child()?.truncationReasons ?? [];
  });

  const parentChild = computed(() => {
    const parentId = child()?.parentId;
    if (!parentId) return undefined;
    return sessionChildren().find((item) => item.id === parentId);
  });

  const nestedChildren = computed(() =>
    sessionChildren().filter((item) => item.parentId === props.tab.childKey),
  );

  const toggleTool = (key: string) => {
    expandedTools.update((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const statusColor = (status: NativeChildView["status"] | undefined) => {
    if (status === "failed") return c().red;
    if (status === "running") return c().blue;
    if (status === "completed") return c().green;
    return c().muted;
  };

  const metaLine = computed(() => {
    const item = child();
    if (!item) return "";
    const parts = [
      uiText(STATUS_KEYS[item.status]),
      item.background ? uiText("centerSubagentBackground") : "",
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
    if (!item) return "";
    if (item.noTerminalEvent) return uiText("centerSubagentNoTerminalEvent");
    if (item.capability === "summary_only") {
      return uiText("centerSubagentSummaryOnly");
    }
    return "";
  });

  const roundDivider = (index: number) => {
    const all = steps();
    const current = all[index];
    if (!current) return undefined;
    const totalRounds = child()?.rounds ?? 1;
    if (totalRounds <= 1) return undefined;
    const prev = index > 0 ? all[index - 1] : undefined;
    if (index === 0 || (prev && prev.round !== current.round)) {
      return current.round;
    }
    return undefined;
  };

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
          {/* Read-only subagent header strip */}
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
            <StatusDot
              running={child()?.status === "running"}
              failed={child()?.status === "failed"}
              color={statusColor(child()?.status)}
            />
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
                  onPress={() =>
                    props.controller.openSubagent({
                      sessionId: props.tab.sessionId,
                      childKey: parent().id,
                      name: parent().name,
                      taskId: props.tab.taskId,
                      conversationId: props.tab.conversationId,
                    })
                  }
                />
              )}
            </If>
          </View>

          {/* Main scrollable public timeline */}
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
                    retry: () => load(),
                  }}
                  empty={{ title: uiText("centerSubagentEmpty") }}
                />
              }
            >
              <SmoothScroll
                testID="center-subagent-scroll"
                style={{ ...grow, minHeight: 0 }}
                contentStyle={{
                  paddingHorizontal: space[16],
                  paddingVertical: space[12],
                  gap: space[8],
                }}
              >
                <If when={!online()}>
                  <Callout
                    tone="warning"
                    title={uiText("centerSubagentOffline")}
                  />
                </If>
                <If when={capabilityNotice()}>
                  {(notice) => <Callout tone="info" title={notice()} />}
                </If>
                <Each of={truncationMessages(reasons())} key={(msg) => msg}>
                  {(msg) => <Callout tone="warning" title={msg()} />}
                </Each>

                <If
                  when={steps().length > 0}
                  else={
                    <View style={{ gap: space[8] }}>
                      <If when={child()?.summary}>
                        {(summary) => (
                          <View selectable>
                            <Label variant="body">{summary()}</Label>
                          </View>
                        )}
                      </If>
                      <If
                        when={
                          child()?.output &&
                          child()?.output !== child()?.summary
                        }
                      >
                        <View selectable>
                          <Markdown value={child()?.output ?? ""} />
                        </View>
                      </If>
                      <If when={!child()?.summary && !child()?.output}>
                        <Label variant="small" tone="muted">
                          {uiText(
                            child()?.status === "running"
                              ? "centerSubagentWaiting"
                              : "centerSubagentEmpty",
                          )}
                        </Label>
                      </If>
                    </View>
                  }
                >
                  <Each of={keyedSteps()} key={(entry) => entry.key}>
                    {(entry, index) => {
                      const step = () => entry().step;
                      const round = () => roundDivider(index());
                      return (
                        <View style={{ gap: space[4] }}>
                          <If when={round()}>
                            {(value) => (
                              <View
                                style={{
                                  ...row,
                                  alignItems: "center",
                                  gap: space[8],
                                  paddingTop: index() === 0 ? 0 : space[8],
                                }}
                              >
                                <Caption
                                  text={uiText("centerSubagentRound", {
                                    round: value(),
                                  })}
                                />
                                <View
                                  style={{
                                    flex: 1,
                                    height: border.hair,
                                    backgroundColor: c().border,
                                  }}
                                />
                              </View>
                            )}
                          </If>
                          <If when={step().kind === "text"}>
                            {() => {
                              const current = () =>
                                step() as Extract<
                                  NativeChildStep,
                                  { kind: "text" }
                                >;
                              return (
                                <View style={{ gap: space[4] }}>
                                  <Markdown value={current().text} />
                                  <If when={current().truncated}>
                                    <Label variant="caption" tone="muted">
                                      {uiText("centerSubagentStepTruncated")}
                                    </Label>
                                  </If>
                                </View>
                              );
                            }}
                          </If>
                          <If when={step().kind === "tool"}>
                            {() => {
                              const current = () =>
                                step() as Extract<
                                  NativeChildStep,
                                  { kind: "tool" }
                                >;
                              const toolKey = () =>
                                `${current().round}:${current().callId}`;
                              return (
                                <ToolCallCard
                                  tool={toolBlockOf(current())}
                                  expanded={Boolean(expandedTools()[toolKey()])}
                                  onToggle={() => toggleTool(toolKey())}
                                />
                              );
                            }}
                          </If>
                          <If when={step().kind === "status"}>
                            {() => {
                              const current = () =>
                                step() as Extract<
                                  NativeChildStep,
                                  { kind: "status" }
                                >;
                              return (
                                <View
                                  style={{
                                    ...row,
                                    alignItems: "center",
                                    gap: space[8],
                                    paddingVertical: space[2],
                                  }}
                                >
                                  <StatusDot
                                    running={current().status === "running"}
                                    failed={current().status === "failed"}
                                    color={statusColor(current().status)}
                                  />
                                  <Label
                                    variant="caption"
                                    tone={
                                      current().status === "failed"
                                        ? "red"
                                        : "muted"
                                    }
                                    style={{ flex: 1, minWidth: 0 }}
                                  >
                                    {[
                                      uiText(STATUS_KEYS[current().status]),
                                      current().summary,
                                    ]
                                      .filter(Boolean)
                                      .join(" · ")}
                                  </Label>
                                </View>
                              );
                            }}
                          </If>
                        </View>
                      );
                    }}
                  </Each>
                </If>

                <If when={nestedChildren().length > 0}>
                  <View
                    style={{
                      gap: space[4],
                      paddingTop: space[12],
                      borderTopWidth: 1,
                      borderColor: c().border,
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
                            onPress={() =>
                              props.controller.openSubagent({
                                sessionId: props.tab.sessionId,
                                childKey: item().id,
                                name: item().name,
                                taskId: props.tab.taskId,
                                conversationId: props.tab.conversationId,
                              })
                            }
                          />
                        )}
                      </Each>
                    </View>
                  </View>
                </If>
              </SmoothScroll>
            </If>
          </If>
        </View>
      </If>
    </View>
  );
}
