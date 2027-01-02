import { Button, colors, Label, row, control, space } from "../../ui";
import {
  type ConversationResults,
  type MessageView,
  captainOutcomeOperationId,
  captainProposalOf,
  isCaptainOutcome,
  taskMessageMeta,
} from "@yuki/client-contracts";

import { effect, keymap, signal, View, type JSX } from "nsh";

import {
  chatText,
  draft,
  limit,
  openDocDraft,
  serialize,
  submitKeys,
} from "../../components/editor";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import { problemText } from "../../services/problem-text";
import { reviewItemsOf } from "./captain-review";

const EMPTY_NUMBER_MAP: ReadonlyMap<string, number> = new Map();
const taskMetaCache = new WeakMap<
  MessageView["data"],
  ReturnType<typeof taskMessageMeta>
>();

function taskMetaOf(
  data: MessageView["data"],
): ReturnType<typeof taskMessageMeta> {
  const cached = taskMetaCache.get(data);
  if (cached !== undefined) {
    return cached;
  }
  const computed = taskMessageMeta(data);
  taskMetaCache.set(data, computed);
  return computed;
}

function isAnchorCandidate(message: MessageView): boolean {
  if (
    message.data.event === "task_draft_decided" ||
    isCaptainOutcome(message)
  ) {
    return false;
  }
  return (
    message.author === "user" ||
    (message.author === "agent" && message.kind === "message") ||
    reviewItemsOf(message).length > 0 ||
    captainProposalOf(message) !== undefined
  );
}

function canSteer(message: MessageView): boolean {
  return (
    message.author === "user" ||
    (message.author === "agent" && message.kind === "message")
  );
}

function isTaskRunReply(message: MessageView): boolean {
  return (
    message.author === "agent" &&
    message.kind === "message" &&
    typeof message.agentId === "string" &&
    message.agentId.length > 0 &&
    taskMetaOf(message.data).taskRunId !== null
  );
}

function isTaskCommentOnly(message: MessageView): boolean {
  return (
    message.author === "agent" &&
    message.kind === "message" &&
    !isTaskRunReply(message) &&
    message.replyToId === null &&
    message.rootMessageId === message.id
  );
}

function isLegacyTaskComment(message: MessageView): boolean {
  return (
    message.author === "agent" &&
    message.kind === "message" &&
    typeof message.agentId === "string" &&
    message.agentId.length > 0 &&
    message.replyToId === null &&
    message.rootMessageId === message.id &&
    taskMetaOf(message.data).taskRunId === null &&
    message.data.delivery === undefined &&
    message.data.joined === undefined &&
    message.data.woke === undefined &&
    message.data.into === undefined
  );
}

function joinedRepliesOf(message: MessageView): Record<string, string> {
  const raw = message.data.joinedReplies;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, string> = {};
  for (const [agentId, replyId] of Object.entries(raw)) {
    if (
      agentId.length > 0 &&
      typeof replyId === "string" &&
      replyId.length > 0
    ) {
      out[agentId] = replyId;
    }
  }
  return out;
}

function savedSteerCount(message: MessageView): number {
  if (!Array.isArray(message.data.process)) {
    return 0;
  }
  let count = 0;
  for (const step of message.data.process) {
    if (
      typeof step === "object" &&
      step !== null &&
      (step as { type?: unknown }).type === "steer"
    ) {
      count += 1;
    }
  }
  return count;
}

function isExecuting(reply: MessageView): boolean {
  return (
    !taskMetaOf(reply.data).taskReport &&
    (reply.status === "working" ||
      reply.status === "waiting_for_input" ||
      reply.status === "stopping")
  );
}

// In timeline order, each task reply starts a new window for legacy steer evidence.
function taskSteerHistory(messages: MessageView[]) {
  const maxJoinedSeqByReply = new Map<string, number>();
  const explicitSteersByReply = new Map<string, number>();
  let reply: MessageView | undefined;
  for (const message of messages) {
    if (isTaskRunReply(message)) {
      reply = message;
      continue;
    }
    if (
      reply?.agentId === undefined ||
      reply.agentId === null ||
      reply.agentId === "" ||
      message.seq <= reply.seq ||
      !canSteer(message)
    ) {
      continue;
    }
    const joined =
      (joinedRepliesOf(message)[reply.agentId] === reply.id ||
        stringList(message.data.joined).includes(reply.agentId)) &&
      stringList(message.data.woke).length === 0;
    const into = message.data.into;
    if (joined) {
      maxJoinedSeqByReply.set(reply.id, message.seq);
    } else if (
      typeof into !== "string" ||
      (into !== reply.id &&
        into !== reply.replyToId &&
        into !== reply.rootMessageId)
    ) {
      continue;
    }
    explicitSteersByReply.set(
      reply.id,
      (explicitSteersByReply.get(reply.id) ?? 0) + 1,
    );
  }
  return { maxJoinedSeqByReply, explicitSteersByReply };
}

/** Only a legacy pre-reserved reply predates its actual start.
 * New runs create their reply row at run_started, so their own createdAt is authoritative. */
export function taskReplyStart(
  reply: MessageView,
  starts?: ReadonlyMap<string, number>,
): number | undefined {
  const runId = taskMetaOf(reply.data).taskRunId;
  if (!starts || runId === null || !isTaskRunReply(reply)) {
    return undefined;
  }
  const started = starts.get(runId);
  return started !== undefined && started > reply.createdAt
    ? started
    : undefined;
}

function isLegacyQueuedTaskReply(message: MessageView): boolean {
  return isTaskRunReply(message) && message.status === "queued";
}

/**
 * Compatibility for historical databases where the host reserved a task reply
 * at `run_queued` and reused that row at `run_started`. Any top-level message
 * created strictly before the run started (or while a legacy reply is still
 * `queued`) belongs above that reply row. For new runs created at `run_started`,
 * `taskReplyStart` is undefined and this is a no-op.
 */
function orderLegacyPreStartRows(
  rows: MessageView[],
  taskRunStarts?: ReadonlyMap<string, number>,
): MessageView[] {
  if (
    (taskRunStarts?.size ?? 0) === 0 &&
    !rows.some((message) => isLegacyQueuedTaskReply(message))
  ) {
    return rows;
  }
  const ordered: MessageView[] = [];
  for (let i = 0; i < rows.length; i++) {
    const current = rows.at(i);
    if (current === undefined) {
      continue;
    }
    const started = taskReplyStart(current, taskRunStarts);
    const legacyQueued = isLegacyQueuedTaskReply(current);
    if (started === undefined && !legacyQueued) {
      ordered.push(current);
      continue;
    }
    let end = i + 1;
    while (end < rows.length) {
      const next = rows.at(end);
      if (next === undefined || isTaskRunReply(next)) {
        break;
      }
      if (started !== undefined && next.createdAt >= started) {
        break;
      }
      end++;
    }
    for (let j = i + 1; j < end; j++) {
      const preStart = rows.at(j);
      if (preStart !== undefined) {
        ordered.push(preStart);
      }
    }
    ordered.push(current);
    i = end - 1;
  }
  return ordered;
}

const bySeq = (a: MessageView, b: MessageView): number => {
  if (a.seq !== b.seq) {
    return a.seq - b.seq;
  }
  if (a.id === b.id) {
    return 0;
  }
  return a.id < b.id ? -1 : 1;
};

export function indexInserts(
  messages: MessageView[],
  taskRunStarts?: ReadonlyMap<string, number>,
) {
  const byId = new Map<string, MessageView>();
  const proposalByOpId = new Map<string, string>();
  const taskReplyByRunId = new Map<string, MessageView>();
  const anchors = new Set<string>();
  for (const message of messages) {
    byId.set(message.id, message);
    if (isAnchorCandidate(message)) {
      anchors.add(message.id);
    }
    if (typeof message.data.event === "string") {
      const proposal = captainProposalOf(message);
      if (proposal !== undefined) {
        proposalByOpId.set(proposal.operationId, message.id);
      }
    }
    if (isTaskRunReply(message)) {
      const runId = taskMetaOf(message.data).taskRunId;
      if (runId !== null) {
        taskReplyByRunId.set(runId, message);
      }
    }
  }
  const hasTaskRuns = taskReplyByRunId.size > 0;
  const { maxJoinedSeqByReply, explicitSteersByReply } = hasTaskRuns
    ? taskSteerHistory(messages)
    : {
        maxJoinedSeqByReply: EMPTY_NUMBER_MAP,
        explicitSteersByReply: EMPTY_NUMBER_MAP,
      };
  const remainingLegacySteers = new Map<string, number>();
  const inferredAgents = new Map<string, string[]>();
  const resolveFoldTarget = (message: MessageView): string | undefined => {
    if (!canSteer(message) || typeof message.data.into !== "string") {
      return undefined;
    }
    let curId = message.data.into;
    if (curId === message.id || !anchors.has(curId)) {
      return undefined;
    }
    const seen = new Set<string>([message.id]);
    for (let hops = 0; hops < 4; hops++) {
      if (seen.has(curId)) {
        break;
      }
      seen.add(curId);
      const cur = byId.get(curId);
      if (
        cur !== undefined &&
        canSteer(cur) &&
        typeof cur.data.into === "string" &&
        cur.data.into !== cur.id &&
        anchors.has(cur.data.into)
      ) {
        curId = cur.data.into;
        continue;
      }
      break;
    }
    return curId !== message.id && anchors.has(curId) ? curId : undefined;
  };
  const additions = new Map<string, MessageView[]>();
  const processProgress = new Map<string, MessageView[]>();
  const foldedProgress = new Set<string>();
  const foldedTo = new Map<string, string>();
  const visibleRows = new Set<string>();
  const lastAgentReply = new Map<string, MessageView>();
  const lastTaskReplyByAgent = new Map<string, MessageView>();
  const resolveReplyAnchor = (message: MessageView): string => {
    const trigger =
      message.replyToId !== null && message.replyToId !== ""
        ? byId.get(message.replyToId)
        : undefined;
    const root =
      message.rootMessageId !== null && message.rootMessageId !== ""
        ? byId.get(message.rootMessageId)
        : undefined;
    if (trigger !== undefined && isCaptainOutcome(trigger)) {
      const opId = captainOutcomeOperationId(trigger);
      return (
        (opId !== undefined && opId !== ""
          ? proposalByOpId.get(opId)
          : undefined) ?? message.id
      );
    }
    if (trigger !== undefined) {
      const folded = foldedTo.get(trigger.id);
      if (folded !== undefined) {
        return folded;
      }
      if (
        visibleRows.has(trigger.id) &&
        anchors.has(trigger.id) &&
        trigger.author !== "agent"
      ) {
        return trigger.id;
      }
    }
    if (root !== undefined) {
      if (isCaptainOutcome(root)) {
        const opId = captainOutcomeOperationId(root);
        return (
          (opId !== undefined && opId !== ""
            ? proposalByOpId.get(opId)
            : undefined) ?? message.id
        );
      }
      const folded = foldedTo.get(root.id);
      if (folded !== undefined) {
        return folded;
      }
      if (
        visibleRows.has(root.id) &&
        anchors.has(root.id) &&
        root.author !== "agent"
      ) {
        return root.id;
      }
    }
    return message.id;
  };
  const resolveProgressTarget = (
    message: MessageView,
  ): MessageView | undefined => {
    if (
      !hasTaskRuns ||
      message.author !== "agent" ||
      message.kind !== "message" ||
      isTaskRunReply(message)
    ) {
      return undefined;
    }
    const meta = taskMetaOf(message.data);
    if (meta.taskReport) {
      return undefined;
    }
    if (meta.taskRole !== null && meta.taskRole !== "executor") {
      return undefined;
    }
    if (
      typeof message.data.taskRole === "string" &&
      message.data.taskRole !== "executor"
    ) {
      return undefined;
    }
    if (
      message.data.into !== undefined ||
      message.data.joined !== undefined ||
      message.data.woke !== undefined ||
      message.data.delivery !== undefined ||
      message.text.startsWith("[Worker #")
    ) {
      return undefined;
    }

    // 1. Explicit host link written by executor `comment_task`.
    if (meta.progressForReplyId !== null) {
      const reply = byId.get(meta.progressForReplyId);
      if (
        reply !== undefined &&
        isTaskRunReply(reply) &&
        reply.seq < message.seq
      ) {
        return reply;
      }
    }
    if (meta.progressForRunId !== null) {
      const reply = taskReplyByRunId.get(meta.progressForRunId);
      if (reply !== undefined && reply.seq < message.seq) {
        return reply;
      }
    }

    // 2. Legacy mid-run executor progress note without explicit `progressForRunId`.
    if (
      !isLegacyTaskComment(message) ||
      message.agentId === null ||
      message.agentId === ""
    ) {
      return undefined;
    }
    const reply = lastTaskReplyByAgent.get(message.agentId);
    if (reply === undefined || reply.seq >= message.seq) {
      return undefined;
    }
    const started = taskReplyStart(reply, taskRunStarts);
    if (started !== undefined && message.createdAt < started) {
      return undefined;
    }
    const executing = isExecuting(reply);
    const beforeLaterSteer =
      (maxJoinedSeqByReply.get(reply.id) ?? -1) > message.seq;
    const withinRunWindow =
      reply.updatedAt > 0 && message.createdAt <= reply.updatedAt;
    if (!executing && !beforeLaterSteer && !withinRunWindow) {
      return undefined;
    }
    return reply;
  };
  const resolveJoinedTarget = (message: MessageView): string | undefined => {
    if (
      !canSteer(message) ||
      (message.data.joined === undefined &&
        message.data.joinedReplies === undefined)
    ) {
      return undefined;
    }
    const woke = stringList(message.data.woke);
    if (woke.length > 0) {
      return undefined;
    }
    const joined = stringList(message.data.joined);
    const joinedReplies = joinedRepliesOf(message);
    if (joined.length === 0 && Object.keys(joinedReplies).length === 0) {
      return undefined;
    }
    let latest: MessageView | undefined;
    for (const replyId of Object.values(joinedReplies)) {
      const reply = byId.get(replyId);
      if (
        reply !== undefined &&
        reply.id !== message.id &&
        reply.author === "agent" &&
        reply.kind === "message" &&
        (latest === undefined || reply.seq > latest.seq)
      ) {
        latest = reply;
      }
    }
    if (latest === undefined) {
      for (const agentId of joined) {
        const reply =
          lastTaskReplyByAgent.get(agentId) ?? lastAgentReply.get(agentId);
        if (
          reply !== undefined &&
          reply.id !== message.id &&
          (latest === undefined || reply.seq > latest.seq)
        ) {
          latest = reply;
        }
      }
    }
    if (latest === undefined) {
      return undefined;
    }
    const anchor = resolveReplyAnchor(latest);
    return anchor !== message.id && anchors.has(anchor) ? anchor : undefined;
  };
  const resolveLegacyTaskSteer = (message: MessageView): string | undefined => {
    if (lastTaskReplyByAgent.size === 0 || !isLegacyTaskComment(message)) {
      return undefined;
    }
    if (taskMetaOf(message.data).taskRole === "executor") {
      return undefined;
    }
    let latest: MessageView | undefined;
    for (const reply of lastTaskReplyByAgent.values()) {
      if (
        reply.agentId === null ||
        reply.agentId === "" ||
        reply.agentId === message.agentId ||
        reply.seq >= message.seq
      ) {
        continue;
      }
      if (latest === undefined || reply.seq > latest.seq) {
        latest = reply;
      }
    }
    if (
      latest === undefined ||
      latest.agentId === null ||
      latest.agentId === ""
    ) {
      return undefined;
    }
    const started = taskReplyStart(latest, taskRunStarts);
    if (started !== undefined && message.createdAt < started) {
      return undefined;
    }
    const executing = isExecuting(latest);
    const provenByLaterJoin =
      (maxJoinedSeqByReply.get(latest.id) ?? -1) > message.seq;
    let provenBySavedSteers = false;
    if (
      !executing &&
      !provenByLaterJoin &&
      message.createdAt <= latest.updatedAt
    ) {
      let left = remainingLegacySteers.get(latest.id);
      if (left === undefined) {
        left = Math.max(
          0,
          savedSteerCount(latest) - (explicitSteersByReply.get(latest.id) ?? 0),
        );
        remainingLegacySteers.set(latest.id, left);
      }
      if (left > 0) {
        remainingLegacySteers.set(latest.id, left - 1);
        provenBySavedSteers = true;
      }
    }
    if (!executing && !provenByLaterJoin && !provenBySavedSteers) {
      return undefined;
    }
    const anchor = resolveReplyAnchor(latest);
    if (anchor === message.id || !anchors.has(anchor)) {
      return undefined;
    }
    inferredAgents.set(message.id, [latest.agentId]);
    return anchor;
  };
  const rows: MessageView[] = [];
  for (const message of messages) {
    // Written for the agent that drafted the task to read: not shown.
    if (message.data.event === "task_draft_decided") {
      continue;
    }
    const progressReply = resolveProgressTarget(message);
    if (progressReply !== undefined) {
      foldedProgress.add(message.id);
      foldedTo.set(message.id, progressReply.id);
      const bucket = processProgress.get(progressReply.id) ?? [];
      bucket.push(message);
      processProgress.set(progressReply.id, bucket);
      continue;
    }
    const target =
      resolveFoldTarget(message) ??
      resolveJoinedTarget(message) ??
      resolveLegacyTaskSteer(message);
    if (target !== undefined) {
      foldedTo.set(message.id, target);
      const list = additions.get(target) ?? [];
      list.push(message);
      additions.set(target, list);
      continue;
    }
    rows.push(message);
    visibleRows.add(message.id);
    if (
      isTaskRunReply(message) &&
      message.agentId !== null &&
      message.agentId !== ""
    ) {
      lastTaskReplyByAgent.set(message.agentId, message);
      lastAgentReply.set(message.agentId, message);
    } else if (
      message.author === "agent" &&
      message.kind === "message" &&
      message.agentId !== null &&
      message.agentId !== "" &&
      // Standalone task comments (e.g. post-run Leader comments or progress notes) must never
      // hijack steer routing away from the task's actual run reply.
      !(isTaskCommentOnly(message) && lastTaskReplyByAgent.has(message.agentId))
    ) {
      lastAgentReply.set(message.agentId, message);
    }
  }
  // A steer stays in the round it joined. Its words are drawn on the reply they cut, between
  // that reply's processes, in the order the steers arrived — not back inside the anchor bubble.
  const processInserts = new Map<string, MessageView[]>();
  const bubble = new Map<string, MessageView[]>();
  const steerAgents = (message: MessageView): string[] | undefined => {
    const joined = stringList(message.data.joined);
    if (joined.length > 0) {
      return joined;
    }
    const inferred = inferredAgents.get(message.id);
    if (inferred !== undefined) {
      return inferred;
    }
    return message.mentions.length > 0 ? message.mentions : undefined;
  };
  const preferReply = (
    current: MessageView,
    next: MessageView,
    insertSeq: number,
  ): MessageView => {
    const currentPrior = current.seq < insertSeq;
    const nextPrior = next.seq < insertSeq;
    if (nextPrior !== currentPrior) {
      return nextPrior ? next : current;
    }
    if (nextPrior) {
      return next.seq > current.seq ? next : current;
    }
    return next.seq < current.seq ? next : current;
  };
  // A reply can be addressed directly or through its prompt. Resolve anchors only
  // after folding, when all trigger and root rows have their final destinations.
  const repliesByAnchor = new Map<string, MessageView[]>();
  function addReply(anchor: string, reply: MessageView): void {
    const replies = repliesByAnchor.get(anchor) ?? [];
    replies.push(reply);
    repliesByAnchor.set(anchor, replies);
  }
  if (additions.size > 0) {
    for (const reply of messages) {
      if (
        reply.author !== "agent" ||
        reply.kind !== "message" ||
        foldedProgress.has(reply.id) ||
        (hasTaskRuns && isTaskCommentOnly(reply))
      ) {
        continue;
      }
      const anchor = resolveReplyAnchor(reply);
      if (additions.has(anchor)) {
        addReply(anchor, reply);
      }
      if (anchor !== reply.id && additions.has(reply.id)) {
        addReply(reply.id, reply);
      }
    }
  }
  function chooseAnchoredReplies(
    anchorId: string,
    insert: MessageView,
    chosen: Map<string, MessageView>,
  ): void {
    const agents = steerAgents(insert);
    for (const reply of repliesByAnchor.get(anchorId) ?? []) {
      if (reply.id === insert.id) {
        continue;
      }
      if (agents !== undefined && !agents.includes(reply.agentId ?? "")) {
        continue;
      }
      const key = reply.agentId ?? reply.id;
      const current = chosen.get(key);
      chosen.set(
        key,
        current === undefined ? reply : preferReply(current, reply, insert.seq),
      );
    }
  }
  for (const [anchorId, list] of additions) {
    const kept: MessageView[] = [];
    for (const insert of list) {
      const joinedReplies = joinedRepliesOf(insert);
      const chosen = new Map<string, MessageView>();
      for (const [agentId, replyId] of Object.entries(joinedReplies)) {
        const reply = byId.get(replyId);
        if (
          reply !== undefined &&
          reply.id !== insert.id &&
          reply.author === "agent" &&
          reply.kind === "message" &&
          !foldedProgress.has(reply.id)
        ) {
          chosen.set(agentId, reply);
        }
      }
      if (chosen.size === 0) {
        chooseAnchoredReplies(anchorId, insert, chosen);
      }
      if (chosen.size === 0) {
        kept.push(insert);
        continue;
      }
      for (const reply of chosen.values()) {
        // A jump to a task insert must land on the row drawing it, even when
        // the original prompt is several records above that reply.
        if (chosen.size === 1 && isTaskRunReply(reply)) {
          foldedTo.set(insert.id, reply.id);
        }
        const bucket = processInserts.get(reply.id) ?? [];
        bucket.push(insert);
        processInserts.set(reply.id, bucket);
      }
    }
    if (kept.length > 0) {
      bubble.set(anchorId, kept);
    }
  }
  for (const list of processInserts.values()) {
    list.sort(bySeq);
  }
  for (const list of processProgress.values()) {
    list.sort(bySeq);
  }
  const recipients = new Map<string, string[]>();
  for (const message of rows) {
    if (
      message.author === "agent" &&
      message.kind === "message" &&
      message.agentId !== null &&
      message.agentId !== "" &&
      (message.status === "working" || message.status === "waiting_for_input")
    ) {
      const anchorId = resolveReplyAnchor(message);
      const ids = recipients.get(anchorId) ?? [];
      if (!ids.includes(message.agentId)) {
        ids.push(message.agentId);
      }
      recipients.set(anchorId, ids);
    }
  }
  // Only display rows adjust for legacy pre-reserved replies; seq stays
  // untouched for routing, history, pagination, and read cursors.
  const orderedRows = hasTaskRuns
    ? orderLegacyPreStartRows(rows, taskRunStarts)
    : rows;
  return {
    rows: orderedRows,
    byId,
    additions: bubble,
    processInserts,
    processProgress,
    foldedTo,
    recipients,
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      )
    : [];
}

/**
 * The words to add to a turn that is still running, in the popover under the
 * message or card it answers: the chat's text (`chatText`: formatted, long pastes
 * folded; no `@` and no files, a steer carries text to the agents already
 * replying), who it goes to and the Insert button. Its draft is kept per
 * target row, so closing the popover loses nothing.
 */
/** The insert popover: its width, the room it keeps while its draft loads, its editor's bounds. */
const popoverWidth = 288;
const placeholderHeight = 120;
const editorHeight = { min: 72, max: 200 } as const;

export function InsertMessage(props: {
  message: MessageView;
  recipients: () => string[];
  initialRecipients: string[];
  phone: boolean;
  onClose: () => void;
  onLate: () => void;
}): JSX.Element {
  const host = useHost();
  const store = openDocDraft(
    `yuki.insert.v1.${JSON.stringify([
      hostIdentity(host.address()),
      props.message.conversationId,
      props.message.id,
    ])}`,
  );
  return (
    <View style={{ width: popoverWidth }}>
      <If when={store.readFailed() || store.failedWrite()}>
        <View style={{ ...row, gap: space[8], padding: space[8] }}>
          <Label variant="small" tone="red" style={{ flex: 1 }}>
            {uiText(
              store.readFailed() ? "composerReadFailed" : "composerSaveFailed",
            )}
          </Label>
          <Button
            label={uiText("retry")}
            size={control.sm}
            onPress={() => {
              if (store.readFailed()) {
                void store.retryLoad();
              } else {
                store.retrySave();
              }
            }}
          />
        </View>
      </If>
      <If when={!store.readFailed()}>
        <If
          when={store.ready()}
          else={<View style={{ height: placeholderHeight }} />}
        >
          {() => <InsertBody {...props} store={store} />}
        </If>
      </If>
    </View>
  );
}

function InsertBody(props: {
  message: MessageView;
  recipients: () => string[];
  initialRecipients: string[];
  phone: boolean;
  onClose: () => void;
  onLate: () => void;
  store: ReturnType<typeof openDocDraft>;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const sending = signal(false);
  const error = signal("");
  const targets = signal(props.initialRecipients);
  effect(() => {
    const live = props.recipients();
    if (live.length > 0) {
      targets.set(live);
    }
  });
  const limits = limit();
  const out = serialize();
  /** One id per wording, so a retry of the same words is the same message. */
  let attempt: { text: string; id: string } | undefined;
  const editor = chatText.createEditor({
    doc: props.store.doc(),
    plugins: [
      submitKeys({ onSubmit: () => void send() }),
      draft({ save: props.store.save }),
      limits,
      out,
    ],
  });
  editor.onChange(() => {
    error.set("");
  });
  async function send(): Promise<void> {
    if (
      out.state().blank ||
      limits.tooLong() ||
      sending() ||
      host.status() !== "open"
    ) {
      return;
    }
    const sent = out.read();
    if (attempt?.text !== sent.text) {
      attempt = { text: sent.text, id: crypto.randomUUID() };
    }
    sending.set(true);
    error.set("");
    try {
      const result = await host.call<ConversationResults["send"]>(
        "conversations",
        "send",
        {
          conversationId: props.message.conversationId,
          text: sent.text,
          blocks: sent.blocks.length ? sent.blocks : undefined,
          into: props.message.id,
          mentions: targets(),
          mode: "steer",
          clientId: attempt.id,
        },
      );
      editor.clear();
      attempt = undefined;
      if (result.message.data.into !== props.message.id) {
        props.onLate();
      }
      props.onClose();
    } catch (cause) {
      error.set(problemText(cause));
    } finally {
      sending.set(false);
    }
  }
  const names = (): string =>
    targets()
      .map((id) => host.agent(id)?.name ?? id)
      .join(", ");
  const canSend = (): boolean =>
    !out.state().blank && !limits.tooLong() && host.status() === "open";
  return (
    <View testID="insert-popover" style={{ width: popoverWidth }}>
      <View style={{ padding: space[8], gap: space[4] }}>
        <If when={limits.tooLong()}>
          <Label variant="caption" tone="warning">
            {uiText("composerTooLong")}
          </Label>
        </If>
        <chatText.Editor
          editor={editor}
          label={uiText("insertMessage")}
          placeholder={uiText("addToThisTurn")}
          autoFocus
          variant="small"
          minHeight={editorHeight.min}
          maxHeight={editorHeight.max}
          padding={{
            top: space[8],
            bottom: space[8],
            left: space[8],
            right: space[8],
          }}
          style={{ borderWidth: 1, borderColor: c().border }}
        />
      </View>
      <If when={error()}>
        <Label
          variant="caption"
          tone="red"
          style={{ paddingHorizontal: space[8], paddingBottom: space[8] }}
        >
          {error()}
        </Label>
      </If>
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          gap: space[8],
          paddingHorizontal: space[8],
          paddingBottom: space[8],
        }}
      >
        <Label variant="caption" tone="faint" lines={1} style={{ flex: 1 }}>
          {props.phone
            ? uiText("to", { join: names() })
            : uiText("insertHint", {
                names: names(),
                key: keymap.label("enter"),
              })}
        </Label>
        <Button
          label={uiText("insert")}
          size={control.sm}
          labelTone={canSend() ? "ink" : "faint"}
          dimDisabled={false}
          disabled={!canSend()}
          busy={sending()}
          onPress={() => void send()}
        />
      </View>
    </View>
  );
}
