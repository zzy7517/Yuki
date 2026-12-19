import type {
  ChatAnswer,
  ChatAsk,
  ChatAskQuestion,
} from "@eta/client-contracts";
import { effect, signal, View } from "nsh";
import { Field, Label, row, textFaces, textStyle } from "../../components";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  QuestionFrame,
  Choice,
  answerWidth,
  questionSubmission,
} from "./question-card";
import { bindCardKeys, CardKeys } from "./card-keys";

/**
 * A question the runtime asked in a conversation (`data.ask`). The answer is
 * `Session.answerQuestion`: the turn is still the runtime's, and it goes on
 * from here.
 */
export function AskCard(props: {
  ask: ChatAsk;
  conversationId: string;
  messageId: string;
  agentId: string | null;
}) {
  const host = useHost();
  const type = textFaces();
  const picked = signal<Record<string, string[]>>({});
  const texts = signal<Record<string, string>>({});
  const cardId = (): string => `ask:${props.messageId}`;
  const keyed = (): boolean => CardKeys()({ kind: "question", id: cardId() });
  const { busy, submit } = questionSubmission(cardId);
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
    props.ask.questions.every((question) => answered(question));
  function selected(id: string): string[] {
    return picked()[id] ?? [];
  }
  function written(id: string): string {
    return texts()[id] ?? "";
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
    const answers: Record<string, { selected?: string[]; text?: string }> = {};
    for (const question of props.ask.questions) {
      const choice = selected(question.id);
      const text = written(question.id).trim();
      answers[question.id] = {
        ...(choice.length === 0 ? {} : { selected: choice }),
        ...(text === "" ? {} : { text }),
      };
    }
    return { kind: "answered", answers };
  }
  async function send(given: ChatAnswer): Promise<void> {
    await submit(given.kind, () =>
      host.call("conversations", "answerAsk", {
        conversationId: props.conversationId,
        messageId: props.messageId,
        requestId: props.ask.requestId,
        answer: given,
      }),
    );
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
      const had = current[question.id] ?? [];
      const next = question.multiSelect
        ? had.includes(label)
          ? had.filter((one) => one !== label)
          : [...had, label]
        : [label];
      return { ...current, [question.id]: next };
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
      testID={`ask-${props.messageId}`}
      agentId={props.agentId}
    >
      <Each of={props.ask.questions}>
        {(question) => (
          <View style={{ paddingHorizontal: space[12], paddingTop: space[8] }}>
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
                    selected={selected(question().id).includes(option().label)}
                    disabled={busy()}
                    onPress={() => choose(question(), option().label)}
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
                onChange={(text) =>
                  texts.update((current) => ({
                    ...current,
                    [question().id]: text,
                  }))
                }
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
      <View
        style={{
          ...row,
          flexWrap: "wrap",
          gap: space[4],
          paddingHorizontal: space[12],
          paddingBottom: space[12],
        }}
      >
        <If when={!instant()}>
          <Choice
            label={uiText("send")}
            disabled={busy() || !ready()}
            busy={busy()}
            onPress={() => void send(answer())}
          />
        </If>
        <Choice
          label={uiText("giveUp")}
          quiet
          disabled={busy()}
          onPress={() => void send({ kind: "declined" })}
        />
      </View>
    </QuestionFrame>
  );
}
