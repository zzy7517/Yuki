import { type JSX, signal, View } from "nsh";
import { Button, Field, Label, row, Selectable } from "../../components";
import { control, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { Disclosure } from "../../ui";
import { QuestionForm } from "./approvals";
import { AskCard } from "./ask";
import type { Need } from "./needs-you-model";
import { questionSubmission } from "./question-card";

function Body(props: { text: string }): JSX.Element {
  const long = (): boolean =>
    props.text.length > 80 || props.text.split("\n").length > 4;
  const expanded = signal(false);
  return (
    <Disclosure.Root open={expanded} onOpenChange={expanded.set}>
      <Selectable>
        <Label variant="small" lines={long() && !expanded() ? 4 : undefined}>
          {props.text}
        </Label>
      </Selectable>
      <If when={long()}>
        <Disclosure.Trigger
          label={uiText(expanded() ? "needsLess" : "needsMore")}
        />
      </If>
    </Disclosure.Root>
  );
}

const actions = { ...row, flexWrap: "wrap" as const, gap: space[8] };

export function NeedActions(props: { item: Need }): JSX.Element {
  const host = useHost();
  // The keyed row owns its input and captures the exact request shown at mount.
  const item = props.item;
  if (item.kind === "decision") {
    const q = item.question;
    return q.ask && q.conversationId && q.replyId ? (
      <AskCard
        inline
        ask={q.ask}
        conversationId={q.conversationId}
        messageId={q.replyId}
        agentId={q.agentId}
      />
    ) : (
      <QuestionForm item={q} />
    );
  }
  const { submit, busy, key } = questionSubmission(() => item.id);
  const disabled = (): boolean => busy() || host.state().status !== "open";
  const text = signal("");
  const button = (
    label: Parameters<typeof uiText>[0],
    work: () => Promise<unknown>,
    ready = (): boolean => true,
  ): JSX.Element => (
    <Button
      label={uiText(label)}
      size={control.md}
      tone={label === "needsApprove" ? "primary" : "plain"}
      disabled={disabled() || !ready()}
      busy={key() === label}
      onPress={() => {
        if (!disabled() && ready()) {
          void submit(label, work);
        }
      }}
    />
  );
  switch (item.kind) {
    case "review": {
      const review = { taskId: item.taskId, id: item.id };
      return (
        <>
          <Body text={item.summary} />
          <Field
            compact
            label={uiText("needsFeedback")}
            placeholder={uiText("needsFeedback")}
            value={text()}
            onChange={text.set}
          />
          <View style={actions}>
            {button(
              "needsApprove",
              () =>
                host.call("inbox", "review", { ...review, decision: "accept" }),
              () => !text().trim(),
            )}
            <If when={host.can("tasks.update")}>
              {button(
                "needsLater",
                () =>
                  host.call("tasks", "update", {
                    taskId: item.taskId,
                    status: "later",
                  }),
                () => !text().trim(),
              )}
            </If>
            {button(
              "needsReturn",
              () =>
                host.call("inbox", "review", {
                  ...review,
                  decision: "return",
                  feedback: text().trim(),
                }),
              () => text().trim().length > 0,
            )}
          </View>
        </>
      );
    }
    case "permission": {
      const { request, agent } = item;
      const valid = (): boolean => item.at > Date.now();
      return (
        <>
          <Label variant="small">
            {uiText("needsScope", { sender: request.senderId, agent })}
          </Label>
          <View style={actions}>
            {button(
              "needsAllow",
              () => host.call("channels", "confirmPair", request),
              valid,
            )}
            {button(
              "needsDeny",
              () => host.call("channels", "rejectPair", request),
              valid,
            )}
          </View>
        </>
      );
    }
    case "draft": {
      const target = {
        conversationId: item.conversationId,
        messageId: item.messageId,
      };
      return (
        <>
          <Label variant="small" weight={weight.medium}>
            {item.title}
          </Label>
          <Label variant="caption" tone="muted">
            {uiText("needsAssign", { agent: item.executor })}
          </Label>
          <Body text={item.body} />
          <View style={actions}>
            {button(item.backlog ? "needsBacklog" : "needsStart", () =>
              host.call("tasks", "confirmDraft", target),
            )}
            {button("needsDecline", () =>
              host.call("tasks", "discardDraft", target),
            )}
          </View>
        </>
      );
    }
    case "report":
      return (
        <>
          <Body text={item.body} />
          <View style={actions}>
            {button("inboxMarkRead", () =>
              host.call("inbox", "markRead", { ids: [item.id], unread: false }),
            )}
          </View>
        </>
      );
  }
}
