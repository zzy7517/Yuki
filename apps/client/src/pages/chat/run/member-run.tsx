import {
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  Selectable,
  SmoothScroll,
  CloseButton,
  StatusDot,
  avatar,
  control,
  icon,
  opacity,
  space,
  weight,
} from "../../../ui";
import {
  type AttachmentView,
  type LogBlock,
  type MessageView,
  type SessionViewSections,
  type TranscriptSection,
  type ViewCore,
  logBlocks,
  runFromOf,
  savedTools,
  type AgentMessage,
} from "@yuki/client-contracts";
import {
  type JSX,
  type ViewRef,
  cleanup,
  computed,
  effect,
  signal,
  View,
} from "nsh";

import { DetailSkeleton } from "../../../components";
import { AgentFace } from "../../../components/agent-face";

import { formatLocale, uiText } from "../../../i18n";
import { clock, followSession, useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import { replyContent } from "../conversation-policy";
import { activeReply } from "../member-status";
import {
  resolveTaskMessageRole,
  senderWithRole,
  type TaskRoleContext,
} from "../task-role";
import {
  replyRun,
  runDuration,
  runInView,
  runKinds,
  transcriptTiming,
} from "./run-timing";
import { TranscriptLine } from "./transcript-line";

function runDate(at: number): string {
  const date = new Date(at);
  const day =
    date.toDateString() === new Date().toDateString()
      ? uiText("todayDate")
      : date.toLocaleDateString(formatLocale(), {
          month: "short",
          day: "numeric",
        });
  if (formatLocale() === "zh-CN") {
    return `${day} ${clock(at)}`;
  }
  const hour = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${day} ${hour % 12 || 12}:${minutes} ${hour < 12 ? "AM" : "PM"}`;
}

/**
 * What a finished reply kept on its row, as a log: its process, then its answer. What a reply is
 * read from when its session no longer holds its run (a member that left, an old run, a page
 * opened afresh before the session came).
 */
function savedLog(
  reply: MessageView,
  inserts: readonly MessageView[],
): LogBlock[] {
  // A saved steer keeps no words. The Nth one is the Nth insert, as the log's own user line,
  // so 查看全部 still has what was said once the session is gone.
  let insertAt = 0;
  const { steps, answer } = replyContent(reply);
  const blocks = steps.flatMap((block): LogBlock[] => {
    if (block.type !== "steer") {
      return [block];
    }
    const insert = inserts[insertAt++];
    return insert ? [{ type: "user", id: insert.id, text: insert.text }] : [];
  });
  return answer !== undefined && answer !== ""
    ? [...blocks, { type: "text", id: "answer", text: answer }]
    : blocks;
}

/** The bar of a run's timing, and a row of its legend under it. */
const timingBarHeight = 8;
const legendRowHeight = { phone: 16, desktop: 20 } as const;

export function MemberRun(props: {
  /** The member's session; a finished reply can be read without one. */
  session?: string | null;
  agentId: string;
  phone: boolean;
  reply?: MessageView;
  /** Inserts that cut this reply, in order, for a saved log whose steers keep no words. */
  inserts?: MessageView[];
  /** Task role context, when opened from a task conversation. */
  taskContext?: TaskRoleContext;
  /** Tabs drawn in the header row before Expand and Close, off a phone (the member's Inspect). */
  tabs?: JSX.Element;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const expanded = signal(false);
  const selected = signal("");
  const open = signal<Record<string, boolean>>({});
  const now = signal(Date.now());
  const refs = new Map<string, ViewRef>();
  const target =
    props.session !== undefined &&
    props.session !== null &&
    props.session !== ""
      ? `sessions.${props.session}`
      : "";
  followSession(() => props.session ?? undefined);
  const transcript = (): TranscriptSection | undefined =>
    host.section<TranscriptSection>(target, "transcript");
  const core = (): ViewCore | undefined =>
    host.section<ViewCore>(target, "core");
  const systems = () =>
    host.section<SessionViewSections["systems"]>(target, "systems");
  const modelSection = () =>
    host.section<SessionViewSections["model"]>(target, "model");
  /**
   * The session's level as it runs: the one asked for, or, where the model does not take it, the
   * model's default with the asked one named. A host too old to say what was asked shows what runs.
   */
  const thinkingText = (): string => {
    const section = modelSection();
    if (section === undefined) {
      return uiText("defaultThinking");
    }
    const asked =
      section.thinkingAsked === undefined
        ? section.thinkingLevel === "off"
          ? null
          : section.thinkingLevel
        : section.thinkingAsked;
    if (asked === null) {
      return uiText("defaultThinking");
    }
    return asked === section.thinkingLevel
      ? uiText("runThinkingLevel", { level: asked })
      : uiText("runThinkingFellBack", { level: asked });
  };
  const online = (): boolean => host.state().status === "open";
  /** The reply is still being written. */
  const replyLive = (): boolean =>
    props.reply !== undefined && activeReply(props.reply.status);
  /**
   * Whether the reply's run is in the view the panel reads: the reply is at work, its row says
   * where the run starts, and the view holds a row of it. Until then the view is the last run's,
   * its stream included, so a reply queued behind the run at work is not that run.
   */
  const replyRunInView = (): boolean =>
    props.reply !== undefined &&
    replyLive() &&
    runInView(transcript()?.messages ?? [], runFromOf(props.reply.data));
  const running = (): boolean =>
    core()?.running === true && (!props.reply || replyRunInView());
  const stream = (): AgentMessage | undefined =>
    running() || !props.reply ? core()?.streaming : undefined;
  effect(() => {
    if (!running() || !online()) {
      return;
    }
    now.set(Date.now());
    const timer = setInterval(() => {
      now.set(Date.now());
    }, 1000);
    cleanup(() => {
      clearInterval(timer);
    });
  });

  const rows = computed(() => {
    const messages = transcript()?.messages ?? [];
    if (props.reply) {
      return (
        replyRun(
          messages,
          props.reply,
          replyLive(),
          savedTools(props.reply.data)[0]?.id,
        ) ?? []
      );
    }
    const briefing = messages.findLastIndex(
      (entry) => entry.message.role === "user",
    );
    return messages.slice(Math.max(0, briefing));
  });
  const blocks = computed(() =>
    props.reply && rows().length === 0 && !stream()
      ? savedLog(props.reply, props.inserts ?? [])
      : logBlocks(rows(), stream()),
  );
  const savedInsertMeta = computed(() => {
    const map = new Map<
      string,
      { senderLabel?: string; attachments: AttachmentView[] }
    >();
    for (const insert of props.inserts ?? []) {
      const attachments = Array.isArray(insert.data.attachments)
        ? (insert.data.attachments as AttachmentView[])
        : [];
      const baseName =
        insert.author !== "user"
          ? (host.agentDisplay(insert.agentId)?.name ??
            (insert.author === "captain" ? "Captain" : uiText("agent")))
          : undefined;
      const role =
        insert.author !== "user"
          ? resolveTaskMessageRole(insert, props.taskContext, { steered: true })
          : undefined;
      const senderLabel =
        baseName !== undefined ? senderWithRole(baseName, role) : undefined;
      map.set(insert.id, { senderLabel, attachments });
    }
    return map;
  });
  const headerName = (): string => {
    const base = host.agentDisplay(props.agentId)?.name ?? uiText("agent");
    if (!props.reply) {
      return base;
    }
    const role = resolveTaskMessageRole(props.reply, props.taskContext);
    return senderWithRole(base, role);
  };
  const timing = computed(() =>
    transcriptTiming(rows(), stream(), running() ? now() : undefined),
  );
  const stamp = (): number => rows()[0]?.at ?? props.reply?.createdAt;
  const failure = (): string | undefined => {
    if (running() || blocks().some((block) => block.type === "error")) {
      return undefined;
    }
    const from = rows()[0]?.seq;
    const failed = systems()?.rows.findLast(
      (entry) =>
        entry.kind === "run_failed" && from !== undefined && entry.seq >= from,
    );
    if (failed) {
      return failed.args.error
        ? problemText(failed.args.error)
        : uiText("runGenericFailure");
    }
    return props.reply?.status === "failed"
      ? props.reply.text || uiText("runGenericFailure")
      : undefined;
  };
  const visible = computed(() =>
    blocks().filter(
      (block) => block.type !== "thinking" || expanded() || open()[block.id],
    ),
  );

  const details = (): string[] => [
    running() ? uiText("running") : "",
    thinkingText(),
  ];

  function toggleAll(): void {
    const next = !expanded();
    expanded.set(next);
    open.set({});
    if (!next) {
      selected.set("");
    }
  }

  function select(ids: string[]): void {
    const step = blocks().find((block) => ids.includes(block.id));
    if (!step) {
      return;
    }
    selected.set(step.id);
    open.update((items) => ({ ...items, [step.id]: true }));
    setTimeout(() => refs.get(step.id)?.reveal({ vertical: "nearest" }), 0);
  }

  function selectKind(messageBlocks: Iterable<string>): void {
    const ids = [...messageBlocks];
    if (ids.length === 0) {
      return;
    }
    const current = ids.indexOf(selected());
    select([ids[(current + 1) % ids.length]!]);
  }

  const inset = props.phone ? 16 : 12;
  return (
    <View style={grow}>
      <View
        style={{
          paddingHorizontal: inset,
          paddingTop: space[12],
          paddingBottom: props.phone ? space[12] : space[8],
          flexShrink: 0,
          gap: props.phone ? space[8] : space[4],
          borderBottomWidth: 1,
          borderColor: c().border,
        }}
      >
        <View
          style={{
            ...row,
            height: props.phone ? space[24] : control.md,
            gap: space[8],
          }}
        >
          <AgentFace id={props.agentId} size={avatar.sm} />
          <Label variant="small" weight={weight.regular} lines={1}>
            {headerName()}
          </Label>
          <If when={props.phone}>
            <Label
              variant="small"
              tone="muted"
              lines={1}
              style={{ flex: 1, minWidth: 0 }}
            >
              {[stamp() ? runDate(stamp()!) : "", ...details()]
                .filter(Boolean)
                .join(" · ")}
            </Label>
          </If>
          <If when={!props.phone}>
            <If when={stamp()}>
              <Label variant="caption" tone="muted" lines={1}>
                {runDate(stamp()!)}
              </Label>
            </If>
            <Label
              variant="small"
              tone="muted"
              lines={1}
              style={{ flex: 1, minWidth: 0 }}
            >
              {(stamp() ? "· " : "") + details().filter(Boolean).join(" · ")}
            </Label>
            {props.tabs}
            <View
              role="button"
              accessibilityLabel={uiText(
                expanded() ? "collapseDetails" : "expandDetails",
              )}
              onPress={toggleAll}
              focusVisibleStyle={focusRing(c())}
              style={{
                ...row,
                gap: space[4],
                flexShrink: 0,
                cursor: "pointer",
              }}
            >
              <Label variant="caption" tone="muted">
                {uiText(expanded() ? "collapseDetails" : "expandDetails")}
              </Label>
              <Icon name="down" size={icon.sm} tone="muted" />
            </View>
            <CloseButton
              size={control.sm}
              iconSize={icon.md}
              style={{ marginRight: -space[4] }}
              onPress={props.onClose}
            />
          </If>
          <If
            when={
              props.phone && blocks().some((block) => block.type === "thinking")
            }
          >
            <Button
              label={uiText(expanded() ? "collapseDetails" : "expandDetails")}
              icon="down"
              iconOnly
              tone="ghost"
              size={control.sm}
              onPress={toggleAll}
            />
          </If>
        </View>
        <If when={timing()}>
          {(trail) => (
            <>
              <View
                style={{
                  height: timingBarHeight,
                  backgroundColor: c().selected,
                }}
              >
                <Each of={trail().segments} key={(segment) => segment.id}>
                  {(segment) => (
                    <View
                      role="button"
                      accessibilityLabel={uiText(
                        runKinds[segment().kind].label,
                      )}
                      accessibilityState={{
                        selected: segment().blocks.includes(selected()),
                      }}
                      onPress={() => {
                        select(segment().blocks);
                      }}
                      focusVisibleStyle={focusRing(c(), "inset")}
                      style={{
                        position: "absolute",
                        top: 0,
                        bottom: 0,
                        left: `${segment().from}%`,
                        width: `${segment().to - segment().from}%`,
                        backgroundColor: runKinds[segment().kind].color,
                        opacity:
                          selected() && !segment().blocks.includes(selected())
                            ? opacity.muted
                            : 1,
                        cursor: "pointer",
                      }}
                    />
                  )}
                </Each>
              </View>
              <View
                style={{
                  ...row,
                  flexWrap: "wrap",
                  columnGap: space[12],
                  rowGap: props.phone ? space[4] : 1,
                }}
              >
                <Label variant="caption" tone="mutedInk">
                  {uiText("processElapsed", {
                    duration: runDuration(trail().elapsed),
                  })}
                </Label>
                <Each
                  of={Object.keys(runKinds) as (keyof typeof runKinds)[]}
                  key={(kind) => kind}
                >
                  {(kind) => (
                    <If when={trail().totals.get(kind())}>
                      {(duration) => (
                        <View
                          role="button"
                          accessibilityLabel={uiText("showRunSteps", {
                            kind: uiText(runKinds[kind()].label),
                          })}
                          onPress={() => {
                            selectKind(trail().blocksByKind.get(kind()) ?? []);
                          }}
                          focusVisibleStyle={focusRing(c(), "inset")}
                          style={{
                            ...row,
                            gap: space[4],
                            minHeight: props.phone
                              ? legendRowHeight.phone
                              : legendRowHeight.desktop,
                            cursor: "pointer",
                          }}
                        >
                          <StatusDot color={runKinds[kind()].color} />
                          <Label variant="caption" tone="muted">
                            {uiText(runKinds[kind()].label)}
                          </Label>
                          <Label variant="caption" weight={weight.regular}>
                            {runDuration(duration())}
                          </Label>
                        </View>
                      )}
                    </If>
                  )}
                </Each>
              </View>
            </>
          )}
        </If>
      </View>
      <If when={!online()}>
        <View
          style={{
            ...row,
            paddingHorizontal: inset,
            paddingVertical: space[4],
            gap: space[8],
            backgroundColor: c().selected,
          }}
        >
          <Label variant="small" tone="muted" style={{ flex: 1 }}>
            {uiText("runReconnectStatus")}
          </Label>
          <Button
            label={uiText("retry")}
            tone="ghost"
            onPress={host.reconnect}
          />
        </View>
      </If>
      <SmoothScroll style={grow} scrollbar={false}>
        <View style={{ padding: inset }}>
          <Each of={visible()} key={(block) => block.id}>
            {(block, index) => (
              <View
                ref={(ref: ViewRef | null) => {
                  if (ref) {
                    refs.set(block().id, ref);
                  } else {
                    refs.delete(block().id);
                  }
                }}
              >
                <TranscriptLine
                  session={props.session ?? ""}
                  block={block()}
                  durationMs={timing()?.durations.get(block().id)}
                  senderLabel={savedInsertMeta().get(block().id)?.senderLabel}
                  attachments={savedInsertMeta().get(block().id)?.attachments}
                  firstTool={
                    index() === 0 || visible()[index() - 1]?.type !== "tool"
                  }
                  afterTool={visible()[index() - 1]?.type === "tool"}
                  phone={props.phone}
                  opened={open()[block().id] ?? expanded()}
                  selected={selected() === block().id}
                  onToggle={() => {
                    const id = block().id;
                    open.update((items) => ({
                      ...items,
                      [id]: !(items[id] ?? expanded()),
                    }));
                  }}
                />
              </View>
            )}
          </Each>
          <If when={failure()}>
            {(reason) => (
              <Selectable style={{ marginTop: space[8] }}>
                <Label variant="small" tone="red">
                  {`${uiText("runFailed")} · ${reason()}`}
                </Label>
              </Selectable>
            )}
          </If>
          <If when={visible().length === 0 && (failure() ?? "") === ""}>
            <If
              when={
                !!target &&
                !host.state().missing[target] &&
                !transcript() &&
                online()
              }
              else={
                // A reply still at work waits for its agent, begun or not; one that is over and
                // left nothing to read has no transcript.
                <Label tone="muted" variant="small">
                  {!target
                    ? uiText("noRunTranscript")
                    : host.state().missing[target]
                      ? uiText("sessionUnavailable")
                      : !transcript() && !online()
                        ? uiText("offlineRunTranscript")
                        : running() || replyLive()
                          ? uiText("waitingForAgent")
                          : uiText("noRunTranscript")}
                </Label>
              }
            >
              <DetailSkeleton
                label={uiText("loadingRunTranscript")}
                style={{ padding: 0 }}
              />
            </If>
          </If>
        </View>
      </SmoothScroll>
    </View>
  );
}
