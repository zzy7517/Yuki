import {
  answerWidth,
  Choice,
  createInboxAnswer,
  QuestionFrame,
} from "./question-card";
import type {
  CaptainOperationView,
  ChatAsk,
  InboxResponse,
  InteractionView,
  ConversationSummary,
} from "@yuki/client-contracts";
import { effect, type JSX, signal, View } from "nsh";
import { Markdown } from "../../components";

import { uiText } from "../../i18n";
import { relativeTime, useHost } from "../../services/host";
import {
  Descriptions,
  Disclosure,
  Selectable,
  StatusDot,
  Button,
  Caption,
  colors,
  Field,
  focusRing,
  grow,
  Label,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
  control,
  radius,
  space,
  weight,
} from "../../ui";
import { bindCardKeys, CardKeys } from "./card-keys";
import {
  ComputerUseQuestion,
  computerUseRequest,
  type ComputerUseRequest,
} from "./computer-use-question";
import { AskCard } from "./ask";

/** Height of the proposal header. */
const cardHeaderHeight = 32;

/** The strip above the transcript naming a question waiting off screen. */
export const pendingStripHeight = 32;

/** Compact Markdown body for `ask_user` context (`why`), keeping headings balanced under the prompt. */
function QuestionContext(props: { text: string }): JSX.Element {
  return (
    <Markdown
      value={props.text}
      dense
      heading={{ variant: "small", space: space[8], after: space[4] }}
    />
  );
}

export function QuestionForm(props: {
  item: InteractionView;
  onDone?: () => void;
  onConversation?: () => void;
  /** Takes the user to where the question came from; absent when there is no such place. */
  onSource?: () => void;
  sheet?: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const selected = signal<string[]>([]);
  const reply = signal("");
  const {
    key: busy,
    unavailable,
    answer: sendAnswer,
  } = createInboxAnswer(() => props.item);
  const conversation = (): ConversationSummary | undefined =>
    host.conversation(props.item.conversationId);
  async function answer(response: InboxResponse): Promise<void> {
    if (
      await sendAnswer(response, response.kind === "none" ? "skip" : "answer")
    ) {
      props.onDone?.();
    }
  }
  function toggle(option: string): void {
    selected.update((items) =>
      items.includes(option)
        ? items.filter((item) => item !== option)
        : props.item.multi
          ? [...items, option]
          : [option],
    );
  }
  const empty = (): boolean => !selected().length && !reply().trim();
  function submit(): Promise<void> | undefined {
    if (empty()) {
      return;
    }
    return answer(
      selected().length
        ? {
            kind: "selection",
            selections: selected(),
            comment: reply().trim() || undefined,
          }
        : { kind: "freeform", text: reply().trim() },
    );
  }
  const body = (
    <View
      style={
        props.sheet === true
          ? {
              paddingTop: space[4],
              paddingHorizontal: space[16],
              gap: space[12],
            }
          : { gap: space[12] }
      }
    >
      <If when={props.sheet}>
        <Label variant="caption" tone="muted">
          {[conversation()?.name, relativeTime(props.item.createdAt)]
            .filter(Boolean)
            .join(" · ")}
        </Label>
      </If>
      <View style={{ gap: props.sheet === true ? space[12] : space[8] }}>
        <Selectable>
          <Label
            weight={
              props.item.context !== undefined && props.item.context !== ""
                ? weight.medium
                : undefined
            }
          >
            {props.item.prompt}
          </Label>
        </Selectable>
        <If when={props.item.context}>
          {(text) => <QuestionContext text={text()} />}
        </If>
      </View>
      <View
        style={
          props.sheet === true
            ? { gap: space[8] }
            : { ...row, flexWrap: "wrap", gap: space[4] }
        }
      >
        <Each of={props.item.options}>
          {(option) =>
            props.sheet === true ? (
              <Button
                label={option()}
                selected={selected().includes(option())}
                tone={selected().includes(option()) ? "primary" : "plain"}
                end={selected().includes(option()) ? "check" : undefined}
                disabled={busy() !== "" || unavailable()}
                size={control.touch}
                style={{
                  width: "100%",
                  justifyContent: "space-between",
                  paddingHorizontal: space[12],
                }}
                onPress={() => {
                  toggle(option());
                }}
              />
            ) : (
              <Choice
                showHint
                label={option()}
                selected={selected().includes(option())}
                disabled={busy() !== "" || unavailable()}
                onPress={() => {
                  toggle(option());
                }}
              />
            )
          }
        </Each>
      </View>
      <Field
        label={uiText("yourAnswer")}
        value={reply()}
        placeholder={
          props.sheet === true
            ? uiText("orWriteYourOwnAnswer")
            : uiText("yourAnswerProgress")
        }
        onChange={reply.set}
        onSubmit={() => {
          if (props.sheet !== true) {
            void submit();
          }
        }}
        style={
          props.sheet === true
            ? {
                height: control.touch,
                paddingHorizontal: space[12],
              }
            : undefined
        }
      />
    </View>
  );
  return (
    <View
      style={{
        ...(props.sheet === true ? grow : {}),
        backgroundColor: c().canvas,
      }}
    >
      <If when={props.sheet} else={body}>
        <SmoothScroll style={grow} scrollbar={false}>
          {body}
        </SmoothScroll>
      </If>
      <View
        style={{
          ...row,
          justifyContent: "flex-end",
          gap: space[8],
          ...(props.sheet === true
            ? { height: space[64], paddingHorizontal: space[16], flexShrink: 0 }
            : { paddingTop: space[8] }),
          borderTopWidth: props.sheet === true ? 1 : 0,
          borderColor: c().border,
        }}
      >
        <If when={props.sheet}>
          <View style={{ ...row, flex: 1, gap: space[8] }}>
            <If when={props.onConversation}>
              <Button
                label={uiText("openConversation")}
                tone="ghost"
                labelTone="muted"
                size={control.sm}
                onPress={() => props.onConversation?.()}
              />
            </If>
            <If when={props.onSource}>
              <Button
                label={uiText("jumpToSource")}
                tone="ghost"
                labelTone="muted"
                size={control.sm}
                onPress={() => props.onSource?.()}
              />
            </If>
          </View>
          <Button
            label={uiText("skip")}
            size={props.sheet === true ? control.touch : undefined}
            disabled={unavailable() || busy() === "answer"}
            busy={busy() === "skip"}
            onPress={() => void answer({ kind: "none" })}
          />
        </If>
        <Button
          label={uiText("sendAnswer")}
          tone="primary"
          size={props.sheet === true ? control.touch : undefined}
          labelWeight={props.sheet === true ? weight.strong : undefined}
          style={
            props.sheet === true ? { paddingHorizontal: space[16] } : undefined
          }
          disabled={unavailable() || busy() !== "" || empty()}
          busy={busy() === "answer"}
          onPress={() => void submit()}
        />
      </View>
    </View>
  );
}

function SheetProposal(props: {
  operation: CaptainOperationView;
  sheet?: boolean;
  onConversation?: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const op = (): CaptainOperationView => props.operation;
  const { pending, working, decide, shownFields } = createProposal(op, host);
  const title = (): string =>
    String(op().payload.name ?? op().payload.title ?? kindName(op().kind));
  const conversation = (): ConversationSummary | undefined =>
    host.conversation(op().payload.originConversationId as string | undefined);
  return (
    <View style={grow}>
      <SmoothScroll style={grow} scrollbar={false}>
        <View
          style={{
            paddingTop: space[4],
            paddingHorizontal: space[16],
            gap: space[12],
          }}
        >
          <View style={{ gap: space[4] }}>
            <Caption
              text={[
                kindName(op().kind),
                conversation()?.name,
                relativeTime(op().createdAt),
              ]
                .filter(Boolean)
                .join(" · ")}
            />
            <Label variant="subtitle">{title()}</Label>
          </View>
          <Descriptions items={shownFields()} layout="vertical" />
          <If
            when={pending()}
            else={
              <Label
                variant="small"
                tone={op().status === "failed" ? "red" : "muted"}
              >
                {op().status === "failed"
                  ? (op().error?.trim() ?? "") || uiText("proposalFailed")
                  : uiText(proposalStatusBadge(op().status)[0])}
              </Label>
            }
          >
            <If when={props.onConversation}>
              <View style={{ alignSelf: "flex-start" }}>
                <Button
                  label={uiText("proposalSeeConversation")}
                  accessibilityLabel={uiText("openConversation")}
                  tone="ghost"
                  labelTone="muted"
                  size={control.sm}
                  onPress={() => props.onConversation?.()}
                />
              </View>
            </If>
          </If>
        </View>
      </SmoothScroll>
      <If when={pending()}>
        <View
          style={{
            ...row,
            height: space[64],
            flexShrink: 0,
            gap: space[8],
            paddingHorizontal: space[16],
            borderTopWidth: 1,
            borderColor: c().border,
          }}
        >
          <ProposalActions sheet working={working()} decide={decide} />
        </View>
      </If>
    </View>
  );
}

type Decision = "approve" | "reject";

/** Both layouts show the same parameters and lock both actions during submission. */
function createProposal(
  op: () => CaptainOperationView,
  host: ReturnType<typeof useHost>,
) {
  const working = signal<false | Decision>(false);
  const pending = (): boolean =>
    op().requiresApproval && op().status === "pending";
  const shownFields = (): { label: string; value: string }[] =>
    proposalFields(op(), host)
      .filter(([, value]) => value)
      .map(([label, value]) => ({ label: uiText(label), value }));
  async function decide(decision: Decision): Promise<void> {
    if (!pending() || working() !== false) {
      return;
    }
    const operationId = op().id;
    working.set(decision);
    try {
      await host.action(() =>
        host.call("captain", "decideOperation", { operationId, decision }),
      );
    } finally {
      working.set(false);
    }
  }
  return { pending, working, decide, shownFields };
}

function ProposalActions(props: {
  sheet?: boolean;
  working: false | Decision;
  decide: (choice: Decision) => void;
}): JSX.Element {
  const approve = (): JSX.Element => (
    <Button
      label={uiText("proposalCreate")}
      tone="primary"
      size={props.sheet === true ? control.touch : control.sm}
      labelVariant={props.sheet === true ? "small" : "caption"}
      labelWeight={props.sheet === true ? weight.strong : undefined}
      style={{
        paddingHorizontal: props.sheet === true ? space[20] : space[12],
      }}
      disabled={props.working === "reject"}
      busy={props.working === "approve"}
      onPress={() => {
        props.decide("approve");
      }}
    />
  );
  const reject = (): JSX.Element => (
    <Button
      label={uiText("reject")}
      tone={props.sheet === true ? "plain" : "ghost"}
      size={props.sheet === true ? control.touch : control.sm}
      labelVariant={props.sheet === true ? "small" : "caption"}
      labelTone={props.sheet === true ? "ink" : "muted"}
      style={{
        paddingHorizontal: props.sheet === true ? space[16] : space[12],
      }}
      disabled={props.working === "approve"}
      busy={props.working === "reject"}
      onPress={() => {
        props.decide("reject");
      }}
    />
  );
  return props.sheet === true ? (
    <>
      {reject()}
      <View style={{ flex: 1 }} />
      {approve()}
    </>
  ) : (
    <View style={{ ...row, gap: space[8], paddingTop: space[4] }}>
      {approve()}
      {reject()}
    </View>
  );
}

const proposalKinds: Record<string, Parameters<typeof uiText>[0]> = {
  create_group: "proposalNewGroup",
  create_agent: "proposalNewAgent",
  create_routine: "proposalNewRoutine",
};

function kindName(kind: string): string {
  return proposalKinds[kind]
    ? uiText(proposalKinds[kind]!)
    : kind.replaceAll("_", " ");
}

function proposalStatusBadge(
  status: CaptainOperationView["status"],
): [Parameters<typeof uiText>[0], "ink" | "green" | "muted" | "red"] {
  switch (status) {
    case "pending":
      return ["proposalAwaiting", "ink"];
    case "applied":
      return ["proposalCreated", "green"];
    case "rejected":
      return ["proposalRejected", "muted"];
    case "failed":
      return ["proposalFailed", "red"];
    case "expired":
      return ["proposalExpired", "muted"];
    default:
      return ["proposalApproved", "muted"];
  }
}

/** What a proposal of each kind will make, as label and value pairs. */
function proposalFields(
  op: CaptainOperationView,
  host: ReturnType<typeof useHost>,
): [Parameters<typeof uiText>[0], string][] {
  const payload = op.payload;
  const text = (key: string): string =>
    typeof payload[key] === "string" ? (payload[key] as string) : "";
  const names = (ids: unknown): string =>
    Array.isArray(ids)
      ? ids
          .map((id) => host.agent(String(id))?.name)
          .filter(Boolean)
          .join(", ")
      : "";
  switch (op.kind) {
    case "create_group":
      return [
        ["proposalDirectory", text("path") || text("projectName")],
        ["proposalMembers", names(payload.memberIds)],
        ["proposalSteward", names([payload.stewardId])],
        ["proposalGoal", text("goal")],
      ];
    case "create_agent":
      return [
        ["proposalPurpose", text("purpose")],
        ["proposalModel", text("model")],
        ["proposalRuntime", text("runtime")],
      ];
    case "create_routine":
      return [
        ["proposalWhen", text("scheduleText")],
        ["proposalBrief", text("brief")],
      ];
    default:
      return [];
  }
}

interface QuestionProps {
  item: InteractionView;
  onDone?: () => void;
  onConversation?: () => void;
  onSource?: () => void;
  sheet?: boolean;
  /** Docked directly in a page column: scrolls its body while keeping header and choices visible. */
  docked?: boolean;
  keys?: boolean;
  /** Drawn inside something that is already a panel or a drawer: no card of its own. */
  inline?: boolean;
}

/**
 * A question an agent asked: a card in the transcript, a sheet on a phone. The card takes the
 * window's keys (`bindCardKeys`) where `keys` says so, or, unsaid, where the conversation says
 * this is its one card to take them (`CardKeys`).
 *
 * A question that is the host asking a person to let the agent operate an app (`computerUse`)
 * is drawn by `ComputerUseQuestion`, with the code to type to allow; any other by `PlainQuestion`.
 */
export function Question(props: QuestionProps): JSX.Element {
  const request = (): ComputerUseRequest | undefined =>
    computerUseRequest(props.item);
  return (
    <If when={request()} else={<PlainQuestion {...props} />}>
      {(found) => (
        <ComputerUseQuestion
          item={props.item}
          request={found()}
          sheet={props.sheet}
          docked={props.docked}
          keys={props.keys}
          inline={props.inline}
          onDone={props.onDone}
        />
      )}
    </If>
  );
}

/** Whether a question is the host asking a person to let the agent operate an app. */
export function isComputerUseQuestion(item: InteractionView): boolean {
  return computerUseRequest(item) !== undefined;
}

function PlainQuestion(props: QuestionProps): JSX.Element {
  const host = useHost();
  const native = ():
    | { ask: ChatAsk; conversationId: string; replyId: string }
    | undefined => {
    const { ask, conversationId, replyId } = props.item;
    return ask !== undefined &&
      conversationId !== null &&
      conversationId !== "" &&
      replyId !== null &&
      replyId !== ""
      ? { ask, conversationId, replyId }
      : undefined;
  };
  // Key by request so a follow-up on the same reply starts with empty controls.
  function NativeAnswer(): JSX.Element {
    return (
      <If when={native()} else={<Label>{props.item.prompt}</Label>}>
        {(current) => (
          <Each
            of={[current()]}
            key={(request) =>
              JSON.stringify([request.replyId, request.ask.requestId])
            }
          >
            {(request) => (
              <AskCard
                inline={props.sheet}
                docked={props.docked}
                keys={props.keys}
                ask={request().ask}
                conversationId={request().conversationId}
                messageId={request().replyId}
                agentId={props.item.agentId}
                onDone={props.onDone}
              />
            )}
          </Each>
        )}
      </If>
    );
  }
  return (
    <If
      when={props.item.ask}
      else={
        <If
          when={host.can("inbox.answer")}
          else={<Label>{props.item.prompt}</Label>}
        >
          <If
            when={props.sheet}
            else={
              <QuestionCard
                item={props.item}
                docked={props.docked}
                keys={props.keys}
              />
            }
          >
            <QuestionForm {...props} />
          </If>
        </If>
      }
    >
      <If when={props.sheet} else={<NativeAnswer />}>
        <SmoothScroll style={grow} scrollbar={false}>
          <View style={{ padding: space[16], gap: space[12] }}>
            <NativeAnswer />
            <If when={props.onConversation}>
              <Button
                label={uiText("openConversation")}
                tone="ghost"
                size={control.touch}
                onPress={() => props.onConversation?.()}
              />
            </If>
            <If when={props.onSource}>
              <Button
                label={uiText("jumpToSource")}
                tone="ghost"
                size={control.touch}
                onPress={() => props.onSource?.()}
              />
            </If>
          </View>
        </SmoothScroll>
      </If>
    </If>
  );
}

function QuestionCard(props: {
  item: InteractionView;
  docked?: boolean;
  keys?: boolean;
}): JSX.Element {
  const type = textFaces();
  const selected = signal<string[]>([]);
  const reply = signal("");
  const {
    busy,
    key: busyKey,
    unavailable,
    answer,
  } = createInboxAnswer(() => props.item);
  const freeform = (): boolean => props.item.options.length === 0;
  /** Whether this card takes the window's keys: said so, or the conversation's one card that does. */
  const keyed = (): boolean =>
    props.keys ?? CardKeys()({ kind: "question", id: props.item.id });
  /** What Send sends, when there is something to; what Enter sends too. */
  function send(): void {
    if (busy()) {
      return;
    }
    if (freeform()) {
      if (reply().trim()) {
        void answer({ kind: "freeform", text: reply().trim() }, "send");
      }
    } else if (selected().length > 0) {
      void answer({ kind: "selection", selections: selected() }, "send");
    }
  }
  // The window's keys while this is the card that takes them (docs/DESIGN.md §12): Enter sends,
  // Esc answers "No answer", a digit picks that option.
  effect(() => {
    if (!keyed()) {
      return;
    }
    return bindCardKeys({
      enabled: () => !unavailable() && !busy(),
      enter: send,
      escape: () => void answer({ kind: "none" }, "none"),
      digit: (digit) => {
        const option = props.item.options[digit - 1];
        if (option) {
          choose(option);
        }
      },
    });
  });
  function choose(option: string): void {
    // One choice answers at once; several are sent together.
    if (!props.item.multi) {
      void answer({ kind: "selection", selections: [option] }, `opt:${option}`);
      return;
    }
    selected.update((items) =>
      items.includes(option)
        ? items.filter((item) => item !== option)
        : [...items, option],
    );
  }
  const hasContext = (): boolean =>
    props.item.context !== undefined && props.item.context !== "";
  return (
    <QuestionFrame
      id={props.item.id}
      testID={`question-${props.item.id}`}
      docked={props.docked}
      bodyTestID={`question-body-${props.item.id}`}
      actionsTestID={`question-actions-${props.item.id}`}
      separateActions={hasContext()}
      agentId={props.item.agentId}
      actions={
        <>
          <If when={freeform()}>
            <Field
              label={uiText("yourAnswer")}
              value={reply()}
              onChange={(text) => {
                reply.set(text);
              }}
              onSubmit={() => {
                if (reply().trim()) {
                  void answer(
                    { kind: "freeform", text: reply().trim() },
                    "send",
                  );
                }
              }}
              style={{
                width: answerWidth,
                maxWidth: "100%",
                height: control.md,
                ...textStyle(type("small")),
              }}
            />
          </If>
          <Each of={props.item.options}>
            {(option) => (
              <Choice
                label={option()}
                selected={selected().includes(option())}
                disabled={
                  unavailable() || (busy() && busyKey() !== `opt:${option()}`)
                }
                busy={busyKey() === `opt:${option()}`}
                onPress={() => {
                  choose(option());
                }}
              />
            )}
          </Each>
          <If when={props.item.multi || freeform()}>
            <Choice
              label={uiText("send")}
              disabled={
                unavailable() ||
                (busy() && busyKey() !== "send") ||
                (freeform() ? !reply().trim() : selected().length === 0)
              }
              busy={busyKey() === "send"}
              onPress={send}
            />
          </If>
          <Choice
            label={uiText("giveUp")}
            quiet
            disabled={unavailable() || (busy() && busyKey() !== "none")}
            busy={busyKey() === "none"}
            onPress={() => {
              void answer({ kind: "none" }, "none");
            }}
          />
        </>
      }
    >
      <View
        style={{
          paddingVertical: space[8],
          paddingHorizontal: space[12],
          gap: space[8],
        }}
      >
        <Selectable>
          <Label weight={hasContext() ? weight.medium : undefined}>
            {props.item.prompt}
          </Label>
        </Selectable>
        <If when={props.item.context}>
          {(text) => <QuestionContext text={text()} />}
        </If>
      </View>
    </QuestionFrame>
  );
}

/** A question waiting off screen, above the transcript: pressing it goes to the question. */
export function PendingStrip(props: {
  item: InteractionView;
  /** How many other questions wait in the conversation. */
  more: number;
  onJump: (item: InteractionView) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const name = (): string =>
    host.agent(props.item.agentId)?.name ?? uiText("agent");
  // An approval waiting off screen names the app, not the host's sentence about it.
  const text = (): string => {
    const ask = props.item.computerUse;
    return ask === undefined
      ? uiText("waitingForYourAnswer", {
          name: name(),
          prompt: props.item.prompt,
        })
      : uiText("computerUseWaiting", { name: name(), app: ask.appName });
  };
  return (
    <View
      role="button"
      accessibilityLabel={uiText("jumpToQuestion")}
      accessibilityHint={text()}
      onPress={() => {
        props.onJump(props.item);
      }}
      hoverStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c())}
      style={{
        ...row,
        height: pendingStripHeight,
        gap: space[8],
        paddingHorizontal: space[12],
        borderWidth: 1,
        borderColor: c().strong,
        borderRadius: radius.lg,
        backgroundColor: c().canvas,
        cursor: "pointer",
      }}
    >
      <StatusDot color={c().warning} />
      <Label variant="small" lines={1} style={{ flex: 1 }}>
        {text()}
      </Label>
      <If when={props.more > 0}>
        <Label variant="caption" tone="muted" style={{ flexShrink: 0 }}>
          {uiText("moreQuestions", { count: props.more })}
        </Label>
      </If>
      <Label variant="caption" tone="muted" style={{ flexShrink: 0 }}>
        {uiText("jumpToQuestion")}
      </Label>
    </View>
  );
}

/**
 * A change Captain proposed: a card in the transcript, a sheet on a phone. The card takes the
 * window's keys as a question's card does (`CardKeys`): Enter approves, Esc declines, while the
 * proposal waits.
 */
export function Proposal(props: {
  operation: CaptainOperationView;
  sheet?: boolean;
  keys?: boolean;
  onConversation?: () => void;
}): JSX.Element {
  return (
    <If
      when={props.sheet}
      else={<ProposalCard operation={props.operation} keys={props.keys} />}
    >
      <SheetProposal {...props} />
    </If>
  );
}

function ProposalCard(props: {
  operation: CaptainOperationView;
  keys?: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const op = (): CaptainOperationView => props.operation;
  const { pending, working, decide, shownFields } = createProposal(op, host);
  const failed = (): boolean => op().status === "failed";
  const open = signal<boolean | undefined>();
  const expanded = (): boolean => open() ?? (pending() || failed());
  const payload = (): Record<string, unknown> => op().payload;
  const text = (key: string): string =>
    typeof payload()[key] === "string" ? (payload()[key] as string) : "";
  const title = (): string =>
    text("name") || text("title") || op().kind.replaceAll("_", " ");
  const badge = () => proposalStatusBadge(op().status);
  const result = (): string =>
    failed()
      ? (op().error?.trim() ?? "")
      : op().status === "applied" && op().kind === "create_agent"
        ? uiText("proposalAgentReady", { name: title() })
        : "";
  const hasBody = (): boolean =>
    shownFields().length > 0 || pending() || Boolean(result());
  /** Whether this card takes the window's keys: said so, or the conversation's one card that does. */
  const keyed = (): boolean =>
    props.keys ?? CardKeys()({ kind: "proposal", id: op().id });
  // The window's keys while this is the card that takes them (docs/DESIGN.md §12): Enter is the
  // card's own primary action, Esc its decline; neither once the proposal is decided or busy.
  effect(() => {
    if (!keyed()) {
      return;
    }
    return bindCardKeys({
      enabled: () => pending() && !working(),
      enter: () => void decide("approve"),
      escape: () => void decide("reject"),
    });
  });
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: c().border,
        borderRadius: radius.lg,
        overflow: "hidden",
      }}
    >
      <Disclosure.Root open={expanded} onOpenChange={open.set}>
        <Disclosure.Trigger
          label={title()}
          style={{
            height: cardHeaderHeight,
            gap: space[4],
            paddingHorizontal: space[8],
          }}
        >
          <Label variant="caption" tone="muted">
            {kindName(op().kind)}
          </Label>
          <Label
            variant="small"
            weight={weight.strong}
            lines={1}
            style={{ flex: 1 }}
          >
            {title()}
          </Label>
          <View
            style={{
              ...row,
              gap: space[4],
              paddingHorizontal: pending() ? space[4] : 0,
              borderWidth: pending() ? 1 : 0,
              borderColor: c().strong,
              borderRadius: radius.sm,
              flexShrink: 0,
            }}
          >
            <StatusDot
              testID={`proposal-status:${op().id}`}
              color={c()[badge()[1]]}
            />
            <Label variant="caption" tone={badge()[1]}>
              {uiText(badge()[0])}
            </Label>
          </View>
        </Disclosure.Trigger>
        <Disclosure.Content>
          <If when={hasBody()}>
            <View
              style={{
                padding: space[12],
                gap: space[4],
                borderTopWidth: 1,
                borderColor: c().border,
              }}
            >
              <Descriptions items={shownFields()} />
              <If when={pending()}>
                <ProposalActions working={working()} decide={decide} />
              </If>
              <If when={!pending() && result()}>
                <View
                  role={failed() ? "alert" : undefined}
                  style={
                    shownFields().length
                      ? {
                          paddingTop: space[8],
                          borderTopWidth: 1,
                          borderColor: c().border,
                        }
                      : undefined
                  }
                >
                  <Selectable>
                    <Label variant="small" tone={failed() ? "red" : "ink"}>
                      {result()}
                    </Label>
                  </Selectable>
                </View>
              </If>
            </View>
          </If>
        </Disclosure.Content>
      </Disclosure.Root>
    </View>
  );
}
