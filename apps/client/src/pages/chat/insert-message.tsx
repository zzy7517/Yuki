import type { ConversationResults, MessageView } from "@eta/client-contracts";
import {
  captainOutcomeOperationId,
  captainProposalOf,
  isCaptainOutcome,
} from "@eta/client-contracts";
import { effect, signal, View } from "nsh";
import { Button, colors, Label, row } from "../../components";
import {
  chatText,
  draft,
  limit,
  openDocDraft,
  serialize,
  submitKeys,
} from "../../components/eta-editor";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import { reviewItemsOf } from "./captain-review";

function isAnchorCandidate(message: MessageView): boolean {
  if (message.data.event === "task_draft_decided" || isCaptainOutcome(message))
    return false;
  return (
    message.author === "user" ||
    reviewItemsOf(message).length > 0 ||
    captainProposalOf(message) !== undefined ||
    (message.author === "agent" && message.kind === "message")
  );
}

function canSteer(message: MessageView): boolean {
  return (
    message.author === "user" ||
    (message.author === "agent" && message.kind === "message")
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
    typeof message.data.taskRunId !== "string" &&
    message.data.delivery === undefined &&
    message.data.joined === undefined &&
    message.data.woke === undefined &&
    message.data.into === undefined
  );
}

function savedSteerCount(message: MessageView): number {
  if (!Array.isArray(message.data.process)) return 0;
  let count = 0;
  for (const step of message.data.process) {
    if (
      typeof step === "object" &&
      step !== null &&
      (step as { type?: unknown }).type === "steer"
    )
      count += 1;
  }
  return count;
}

export function indexInserts(messages: MessageView[]) {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const proposalByOpId = new Map<string, string>();
  for (const message of messages) {
    const proposal = captainProposalOf(message);
    if (proposal !== undefined)
      proposalByOpId.set(proposal.operationId, message.id);
  }
  const anchors = new Set(
    messages.filter(isAnchorCandidate).map((message) => message.id),
  );
  // Precompute each task reply's span (until the same agent's next task reply) so legacy
  // comments written before host-side `data.joined` recording can still fold cleanly.
  const nextTaskReplySeq = new Map<string, number>();
  const latestTaskReplyByAgent = new Map<string, MessageView>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (
      message.author === "agent" &&
      message.kind === "message" &&
      message.agentId &&
      typeof message.data.taskRunId === "string"
    ) {
      const next = latestTaskReplyByAgent.get(message.agentId);
      nextTaskReplySeq.set(message.id, next ? next.seq : Infinity);
      latestTaskReplyByAgent.set(message.agentId, message);
    }
  }
  const maxJoinedSeqByReply = new Map<string, number>();
  const explicitSteersByReply = new Map<string, number>();
  for (const reply of messages) {
    if (
      reply.author !== "agent" ||
      reply.kind !== "message" ||
      !reply.agentId ||
      typeof reply.data.taskRunId !== "string"
    )
      continue;
    const upper = nextTaskReplySeq.get(reply.id) ?? Infinity;
    let maxJoinedSeq = -1;
    let explicitCount = 0;
    for (const other of messages) {
      if (other.seq <= reply.seq || other.seq >= upper) continue;
      if (!canSteer(other)) continue;
      const joined = stringList(other.data.joined);
      const woke = stringList(other.data.woke);
      if (joined.includes(reply.agentId) && woke.length === 0) {
        explicitCount += 1;
        if (other.seq > maxJoinedSeq) maxJoinedSeq = other.seq;
      } else if (
        typeof other.data.into === "string" &&
        (other.data.into === reply.id ||
          other.data.into === reply.replyToId ||
          other.data.into === reply.rootMessageId)
      ) {
        explicitCount += 1;
      }
    }
    if (maxJoinedSeq > 0) maxJoinedSeqByReply.set(reply.id, maxJoinedSeq);
    explicitSteersByReply.set(reply.id, explicitCount);
  }
  const remainingLegacySteers = new Map<string, number>();
  const inferredAgents = new Map<string, string[]>();
  const resolveFoldTarget = (message: MessageView): string | undefined => {
    if (!canSteer(message) || typeof message.data.into !== "string")
      return undefined;
    let curId = message.data.into;
    if (curId === message.id || !anchors.has(curId)) return undefined;
    const seen = new Set<string>([message.id]);
    for (let hops = 0; hops < 4; hops++) {
      if (seen.has(curId)) break;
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
  const foldedTo = new Map<string, string>();
  const visibleRows = new Set<string>();
  const lastAgentReply = new Map<string, MessageView>();
  const resolveReplyAnchor = (message: MessageView): string => {
    const trigger = message.replyToId ? byId.get(message.replyToId) : undefined;
    const root = message.rootMessageId
      ? byId.get(message.rootMessageId)
      : undefined;
    if (trigger !== undefined && isCaptainOutcome(trigger)) {
      const opId = captainOutcomeOperationId(trigger);
      return (opId ? proposalByOpId.get(opId) : undefined) ?? message.id;
    }
    if (trigger !== undefined) {
      const folded = foldedTo.get(trigger.id);
      if (folded !== undefined) return folded;
      if (
        visibleRows.has(trigger.id) &&
        anchors.has(trigger.id) &&
        trigger.author !== "agent"
      )
        return trigger.id;
    }
    if (root !== undefined) {
      if (isCaptainOutcome(root)) {
        const opId = captainOutcomeOperationId(root);
        return (opId ? proposalByOpId.get(opId) : undefined) ?? message.id;
      }
      const folded = foldedTo.get(root.id);
      if (folded !== undefined) return folded;
      if (
        visibleRows.has(root.id) &&
        anchors.has(root.id) &&
        root.author !== "agent"
      )
        return root.id;
    }
    return message.id;
  };
  const resolveJoinedTarget = (message: MessageView): string | undefined => {
    if (!canSteer(message)) return undefined;
    const joined = stringList(message.data.joined);
    if (joined.length === 0) return undefined;
    const woke = stringList(message.data.woke);
    if (woke.length > 0) return undefined;
    let latest: MessageView | undefined;
    for (const agentId of joined) {
      const reply = lastAgentReply.get(agentId);
      if (
        reply !== undefined &&
        (latest === undefined || reply.seq > latest.seq)
      )
        latest = reply;
    }
    if (latest === undefined) return undefined;
    const anchor = resolveReplyAnchor(latest);
    return anchor !== message.id && anchors.has(anchor) ? anchor : undefined;
  };
  const resolveLegacyTaskSteer = (message: MessageView): string | undefined => {
    if (!isLegacyTaskComment(message)) return undefined;
    let latest: MessageView | undefined;
    for (const reply of lastAgentReply.values()) {
      if (
        typeof reply.data.taskRunId !== "string" ||
        !reply.agentId ||
        reply.agentId === message.agentId ||
        reply.seq >= message.seq
      )
        continue;
      if (latest === undefined || reply.seq > latest.seq) latest = reply;
    }
    if (latest === undefined || !latest.agentId) return undefined;
    const executing =
      (latest.status === "working" ||
        latest.status === "waiting_for_input" ||
        latest.status === "stopping") &&
      latest.data.taskReport !== true;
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
    if (!executing && !provenByLaterJoin && !provenBySavedSteers)
      return undefined;
    const anchor = resolveReplyAnchor(latest);
    if (anchor === message.id || !anchors.has(anchor)) return undefined;
    inferredAgents.set(message.id, [latest.agentId]);
    return anchor;
  };
  const rows: MessageView[] = [];
  for (const message of messages) {
    // Written for the agent that drafted the task to read: not shown.
    if (message.data.event === "task_draft_decided") continue;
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
      message.author === "agent" &&
      message.kind === "message" &&
      message.agentId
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
    if (joined.length > 0) return joined;
    const inferred = inferredAgents.get(message.id);
    if (inferred !== undefined) return inferred;
    return message.mentions.length > 0 ? message.mentions : undefined;
  };
  const preferReply = (
    current: MessageView,
    next: MessageView,
    insertSeq: number,
  ): MessageView => {
    const currentPrior = current.seq < insertSeq;
    const nextPrior = next.seq < insertSeq;
    if (nextPrior !== currentPrior) return nextPrior ? next : current;
    if (nextPrior) return next.seq > current.seq ? next : current;
    return next.seq < current.seq ? next : current;
  };
  for (const [anchorId, list] of additions) {
    const kept: MessageView[] = [];
    for (const insert of list) {
      const agents = steerAgents(insert);
      const chosen = new Map<string, MessageView>();
      for (const reply of messages) {
        if (
          reply.id === insert.id ||
          reply.author !== "agent" ||
          reply.kind !== "message"
        )
          continue;
        if (agents !== undefined && !agents.includes(reply.agentId ?? ""))
          continue;
        const anchored =
          reply.id === anchorId || resolveReplyAnchor(reply) === anchorId;
        if (!anchored) continue;
        const key = reply.agentId ?? reply.id;
        const current = chosen.get(key);
        chosen.set(
          key,
          current === undefined
            ? reply
            : preferReply(current, reply, insert.seq),
        );
      }
      if (chosen.size === 0) {
        kept.push(insert);
        continue;
      }
      for (const reply of chosen.values()) {
        const bucket = processInserts.get(reply.id) ?? [];
        bucket.push(insert);
        processInserts.set(reply.id, bucket);
      }
    }
    if (kept.length > 0) bubble.set(anchorId, kept);
  }
  for (const list of processInserts.values())
    list.sort(
      (a, b) => a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  const recipients = new Map<string, string[]>();
  for (const message of rows) {
    if (
      message.author === "agent" &&
      message.kind === "message" &&
      message.agentId &&
      (message.status === "working" || message.status === "waiting_for_input")
    ) {
      const anchorId = resolveReplyAnchor(message);
      const ids = recipients.get(anchorId) ?? [];
      if (!ids.includes(message.agentId)) ids.push(message.agentId);
      recipients.set(anchorId, ids);
    }
  }
  return { rows, byId, additions: bubble, processInserts, recipients };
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
}) {
  const host = useHost();
  const store = openDocDraft(
    `eta.insert.v1.${JSON.stringify([
      host.address()?.origin,
      props.message.conversationId,
      props.message.id,
    ])}`,
  );
  return (
    <If
      when={store.ready()}
      else={<View style={{ width: popoverWidth, height: placeholderHeight }} />}
    >
      {() => <InsertBody {...props} store={store} />}
    </If>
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
}) {
  const host = useHost();
  const c = colors();
  const sending = signal(false);
  const error = signal("");
  const targets = signal(props.initialRecipients);
  effect(() => {
    const live = props.recipients();
    if (live.length) targets.set(live);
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
  editor.onChange(() => error.set(""));
  async function send() {
    if (
      out.state().blank ||
      limits.tooLong() ||
      sending() ||
      host.state().status !== "open"
    )
      return;
    const sent = out.read();
    if (attempt?.text !== sent.text)
      attempt = { text: sent.text, id: crypto.randomUUID() };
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
      if (result.message.data.into !== props.message.id) props.onLate();
      props.onClose();
    } catch (cause) {
      error.set(problemText(cause));
    } finally {
      sending.set(false);
    }
  }
  const names = () =>
    targets()
      .map((id) => host.agent(id)?.name ?? id)
      .join(", ");
  const canSend = () =>
    !out.state().blank && !limits.tooLong() && host.state().status === "open";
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
            : uiText("insertHint", { names: names() })}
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
