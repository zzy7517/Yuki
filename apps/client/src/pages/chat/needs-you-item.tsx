import { type JSX, signal, View } from "nsh";
import { Button, Field, Label, row, Selectable } from "../../components";
import { control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { CheckControl, Disclosure } from "../../ui";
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
  const { submit, busy, key } = questionSubmission(() => item.id);
  const disabled = (): boolean => busy() || host.state().status !== "open";
  const text = signal("");
  const button = (
    label: string,
    work: () => Promise<unknown>,
    primary = false,
    ready = (): boolean => true,
  ): JSX.Element => (
    <Button
      label={label}
      size={control.md}
      tone={primary ? "primary" : "plain"}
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
      const review = { taskId: item.review.taskId, id: item.id };
      return (
        <>
          <Body text={item.review.summary} />
          <Field
            compact
            label={uiText("needsFeedback")}
            placeholder={uiText("needsFeedback")}
            value={text()}
            onChange={text.set}
          />
          <View style={actions}>
            {button(
              uiText("needsApprove"),
              () =>
                host.call("inbox", "review", { ...review, decision: "accept" }),
              true,
              () => !text().trim(),
            )}
            {button(
              uiText("needsReturn"),
              () =>
                host.call("inbox", "review", {
                  ...review,
                  decision: "return",
                  feedback: text().trim(),
                }),
              false,
              () => text().trim().length > 0,
            )}
          </View>
        </>
      );
    }
    case "permission": {
      const request = {
        channelId: item.channelId,
        code: item.code,
        senderId: item.senderId,
      };
      const valid = (): boolean => item.at > Date.now();
      return (
        <>
          <Label variant="small">
            {uiText("needsScope", { sender: item.senderId, agent: item.agent })}
          </Label>
          <View style={actions}>
            {button(
              uiText("needsAllow"),
              () => host.call("channels", "confirmPair", request),
              false,
              valid,
            )}
            {button(
              uiText("needsDeny"),
              () => host.call("channels", "rejectPair", request),
              false,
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
            {item.draft.title}
          </Label>
          <Label variant="caption" tone="muted">
            {uiText("needsAssign", { agent: item.executor })}
          </Label>
          <Body text={item.draft.description} />
          <View style={actions}>
            {button(
              uiText(
                item.draft.status === "backlog" ? "needsBacklog" : "needsStart",
              ),
              () => host.call("tasks", "confirmDraft", target),
            )}
            {button(uiText("needsDecline"), () =>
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
            {button(uiText("inboxMarkRead"), () =>
              host.call("inbox", "markRead", { ids: [item.id], unread: false }),
            )}
          </View>
        </>
      );
    case "decision": {
      const q = item.question;
      if (q.ask && q.conversationId && q.replyId) {
        return (
          <AskCard
            inline
            ask={q.ask}
            conversationId={q.conversationId}
            messageId={q.replyId}
            agentId={q.agentId}
          />
        );
      }
      const picked = signal<string[]>([]);
      const ready = (): boolean =>
        text().trim().length > 0 || picked().length > 0;
      const reply = async (): Promise<void> => {
        const comment = text().trim();
        const result = await host.call("inbox", "answer", {
          id: q.id,
          response:
            picked().length > 0
              ? {
                  kind: "selection",
                  selections: picked(),
                  ...(comment ? { comment } : {}),
                }
              : { kind: "freeform", text: comment },
        });
        if (!result.answered) {
          throw new Error(uiText("needsChanged"));
        }
      };
      return (
        <>
          <Selectable>
            <Label variant="small" weight={weight.medium}>
              {q.prompt}
            </Label>
          </Selectable>
          <If when={q.context}>
            {(context) => (
              <Label variant="small" tone="muted">
                {context()}
              </Label>
            )}
          </If>
          <Each of={q.options}>
            {(option) => (
              <CheckControl
                label={option()}
                role={q.multi ? undefined : "radio"}
                size={icon.md}
                checked={picked().includes(option())}
                disabled={disabled()}
                style={{ ...row, gap: space[8], minHeight: control.md }}
                onChange={(checked) =>
                  picked.update((had) => {
                    if (!checked) {
                      return had.filter((v) => v !== option());
                    }
                    return q.multi ? [...had, option()] : [option()];
                  })
                }
              >
                <Label variant="small" style={{ flex: 1 }}>
                  {option()}
                </Label>
              </CheckControl>
            )}
          </Each>
          <View style={{ ...row, gap: space[8] }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              <Field
                compact
                label={uiText("needsAnswer")}
                placeholder={uiText("needsAnswer")}
                value={text()}
                onChange={text.set}
                onSubmit={() => {
                  if (ready() && !disabled()) {
                    void submit(uiText("needsReply"), reply);
                  }
                }}
              />
            </View>
            {button(uiText("needsReply"), reply, true, ready)}
          </View>
        </>
      );
    }
  }
}
