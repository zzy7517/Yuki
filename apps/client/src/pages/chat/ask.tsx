import {
  Field,
  Label,
  row,
  Selectable,
  textFaces,
  textStyle,
  control,
  space,
} from "../../ui";
import type {
  ChatAnswer,
  ChatAsk,
  ChatAskQuestion,
} from "@yuki/client-contracts";
import { effect, type JSX, signal, View } from "nsh";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  QuestionFrame,
  Choice,
  answerWidth,
  questionSubmission,
} from "./question-card";
import { bindCardKeys, CardKeys as useCardKeys } from "./card-keys";

/**
 * A question the runtime asked in a conversation (`data.ask`). The answer is
 * `Session.answerQuestion`: the turn is still the runtime's, and it goes on
 * from here.
 */
interface AskCardProps {
  ask: ChatAsk;
  inline?: boolean;
  /** Docked directly in a page column: scrolls questions while keeping actions visible. */
  docked?: boolean;
  /** The docked panel owns shortcuts while it is open. */
  keys?: boolean;
  conversationId: string;
  messageId: string;
  agentId: string | null;
  onDone?: () => void;
}

export function AskCard(props: AskCardProps): JSX.Element {
  const host = useHost();
  return (
    <If
      when={host.can("conversations.answerAsk")}
      else={
        <Each of={props.ask.questions}>
          {(question) => <Label>{question().question}</Label>}
        </Each>
      }
    >
      <AnswerCard {...props} />
    </If>
  );
}

function AnswerCard(props: AskCardProps): JSX.Element {
  const host = useHost();
  const type = textFaces();
  // A runtime may use the question text itself as an ID.
  const picked = signal(new Map<string, string[]>());
  const texts = signal(new Map<string, string>());
  const cardId = (): string =>
    host
      .pending()
      .find(
        (q) =>
          q.replyId === props.messageId && q.questionId === props.ask.requestId,
      )?.id ?? `ask:${props.messageId}`;
  const keyed = (): boolean =>
    props.inline !== true &&
    (props.keys ?? useCardKeys()({ kind: "question", id: cardId() }));
  const { busy: submitting, submit } = questionSubmission(cardId);
  const busy = (): boolean => submitting() || host.state().status !== "open";
  const instant = (): boolean => {
    const question = props.ask.questions[0];
    return (
      props.ask.questions.length === 1 &&
      question !== undefined &&
      (question.options?.length ?? 0) > 0 &&
      !question.multiSelect &&
      !question.allowOther
    );
  };
  const ready = (): boolean =>
    props.ask.questions.every(
      (question) => question.optional === true || answered(question),
    );
  function selected(id: string): string[] {
    return picked().get(id) ?? [];
  }
  function written(id: string): string {
    return texts().get(id) ?? "";
  }
  function answered(question: ChatAskQuestion): boolean {
    const choice = selected(question.id);
    const text = written(question.id).trim();
    const options = question.options?.length ?? 0;
    if (options > 0 && !question.allowOther) {
      return choice.length > 0;
    }
    if (options > 0) {
      return choice.length > 0 || text !== "";
    }
    return text !== "";
  }
  function answer(): ChatAnswer {
    const answers = Object.fromEntries(
      props.ask.questions.map((question) => {
        const choice = selected(question.id);
        const text = written(question.id).trim();
        return [
          question.id,
          {
            ...(choice.length === 0 ? {} : { selected: choice }),
            ...(text === "" ? {} : { text }),
          },
        ] as const;
      }),
    );
    return { kind: "answered", answers };
  }
  async function send(given: ChatAnswer): Promise<void> {
    if (busy()) {
      return;
    }
    const ok = await submit(given.kind, async () => {
      const result = await host.call("conversations", "answerAsk", {
        conversationId: props.conversationId,
        messageId: props.messageId,
        requestId: props.ask.requestId,
        answer: given,
      });
      if (!result.answered) {
        throw new Error(uiText("needsChanged"));
      }
      return true;
    });
    if (ok === true) {
      props.onDone?.();
    }
  }
  function choose(question: ChatAskQuestion, label: string): void {
    if (busy()) {
      return;
    }
    if (!question.multiSelect && instant()) {
      void send({
        kind: "answered",
        answers: { [question.id]: { selected: [label] } },
      });
      return;
    }
    picked.update((current) => {
      const had = current.get(question.id) ?? [];
      const next = question.multiSelect
        ? had.includes(label)
          ? had.filter((one) => one !== label)
          : [...had, label]
        : [label];
      return new Map(current).set(question.id, next);
    });
  }
  effect(() => {
    if (!keyed()) {
      return;
    }
    return bindCardKeys({
      enabled: () => !busy(),
      enter: () => {
        if (ready()) {
          void send(answer());
        }
      },
      escape: () => void send({ kind: "declined" }),
      digit: (digit) => {
        const question =
          props.ask.questions.length === 1 ? props.ask.questions[0] : undefined;
        const option = question?.options?.[digit - 1];
        if (question !== undefined && option !== undefined) {
          choose(question, option.label);
        }
      },
    });
  });
  return (
    <QuestionFrame
      id={cardId()}
      inline={props.inline}
      docked={props.docked}
      bodyTestID={`ask-body-${props.messageId}`}
      separateActions
      testID={`ask-${props.messageId}`}
      agentId={props.agentId}
      actions={
        <>
          <If when={!instant()}>
            <Choice
              label={uiText("send")}
              disabled={busy() || !ready()}
              busy={busy()}
              onPress={() => {
                void send(answer());
              }}
            />
          </If>
          <Choice
            label={uiText("giveUp")}
            quiet
            disabled={busy()}
            onPress={() => {
              void send({ kind: "declined" });
            }}
          />
        </>
      }
    >
      <Each of={props.ask.questions}>
        {(question) => (
          <View
            style={{
              paddingHorizontal: props.inline === true ? 0 : space[12],
              paddingTop: props.inline === true ? 0 : space[8],
            }}
          >
            <Selectable>
              <If when={question().header}>
                {(header) => (
                  <Label variant="caption" tone="muted">
                    {header()}
                  </Label>
                )}
              </If>
              <Label style={{ paddingVertical: space[4] }}>
                {question().question}
              </Label>
            </Selectable>
            <View
              style={{
                ...row,
                flexWrap: "wrap",
                gap: space[4],
                paddingBottom: space[8],
              }}
            >
              <Each of={question().options ?? []}>
                {(option) => (
                  <Choice
                    label={option().label}
                    hint={option().description}
                    showHint={props.inline === true || props.keys !== undefined}
                    selected={selected(question().id).includes(option().label)}
                    disabled={busy()}
                    onPress={() => {
                      choose(question(), option().label);
                    }}
                  />
                )}
              </Each>
            </View>
            <If
              when={
                question().allowOther || (question().options?.length ?? 0) === 0
              }
            >
              <Field
                label={uiText("yourAnswer")}
                value={written(question().id)}
                masked={question().secret}
                onChange={(text) => {
                  texts.update((current) =>
                    new Map(current).set(question().id, text),
                  );
                }}
                onSubmit={() => {
                  if (ready()) {
                    void send(answer());
                  }
                }}
                style={{
                  width: answerWidth,
                  maxWidth: "100%",
                  height: control.md,
                  ...textStyle(type("small")),
                  marginBottom: space[8],
                }}
              />
            </If>
          </View>
        )}
      </Each>
    </QuestionFrame>
  );
}
