import type { MessagePart } from "./model";
import { type ViewRef, type JSX, signal, View } from "nsh";
import { isTaskDispatch } from "@yuki/client-contracts";
import { dispatchLabel } from "../../tasks/dispatch";
import { uiText } from "../../../i18n";
import {
  Badge,
  space,
  Label,
  weight,
  radius,
  Button,
  control,
  Card,
  Disclosure,
  row,
} from "../../../ui";
import { draftTitle } from "../draft-title";
import { chatText } from "../../../components/editor";

const draftTitleWidth = 200;
export function MessageDraft(
  input: MessagePart & {
    onAction: (node: ViewRef | undefined) => void;
    cardIsOpen: () => boolean;
    toggleCard: () => void;
  },
): JSX.Element {
  const { props, host, item, c, mentionRefs, shown } = input.model;
  const cardIsOpen = (): boolean => input.cardIsOpen();
  const toggleCard = (): void => {
    input.toggleCard();
  };
  const draftDispatch = (): string | undefined => {
    const dispatch = item().data.dispatch;
    return isTaskDispatch(dispatch) ? dispatchLabel(dispatch) : undefined;
  };
  const draftDescription = (): string => {
    const { description } = item().data;
    return typeof description === "string" ? description : "";
  };
  const discarded = (): boolean => item().data.discarded === true;
  const busy = signal(false);
  async function discard(): Promise<void> {
    if (busy()) {
      return;
    }
    busy.set(true);
    await host.action(async () => {
      const reply = await host.call("tasks", "discardDraft", {
        conversationId: item().conversationId,
        messageId: item().id,
      });
      return reply;
    });
    busy.set(false);
  }
  /**
   * Who a draft hands the work to, as a reader reads it: the agent the draft names, or the one
   * that proposed it when it names none. The folded line says it, so a draft for another agent is
   * not read as one the proposer will do itself.
   */
  const draftAssignee = (): string => {
    const named = item().data.assignee;
    const id =
      typeof named === "string" && named !== "" ? named : item().agentId;
    if (id === null || id === "") {
      return "";
    }
    const name = host.missing("agents")
      ? id
      : (host.agentDisplay(id)?.name ?? id);
    return uiText("draftFor", { name });
  };
  /** The target project name on a cross-project or general-chat draft, when explicitly named. */
  const draftProject = (): string => {
    const id = item().data.projectId;
    if (typeof id !== "string" || id === "") {
      return "";
    }
    return host.projectDisplay(id)?.name ?? id;
  };
  /** The draft's folded line, with and without a description to open to. */
  const draftHeadStyle = {
    flexWrap: props.phone ? ("wrap" as const) : ("nowrap" as const),
    columnGap: space[8],
    rowGap: space[4],
    paddingVertical: space[8],
    paddingHorizontal: space[12],
  };
  const draftHead = (): JSX.Element => (
    <>
      <Label
        variant="caption"
        tone="faint"
        style={{
          flexShrink: 0,
        }}
      >
        {uiText("taskDraft")}
      </Label>
      <Label
        variant="small"
        weight={weight.regular}
        lines={1}
        style={{ flex: 1, minWidth: props.phone ? draftTitleWidth : 0 }}
      >
        {draftTitle(item())}
      </Label>
      <If when={item().data.executionMode === "swarm"}>
        <Badge
          testID="draft-swarm-badge"
          size="caption"
          tone="neutral"
          icon="swarm"
          label={uiText("swarmModeBadge")}
        />
      </If>
      <If when={draftProject()}>
        <Label
          variant="caption"
          tone="muted"
          lines={1}
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          {draftProject()}
        </Label>
      </If>
      <If when={draftAssignee()}>
        <Label
          variant="caption"
          tone="muted"
          lines={1}
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          {draftAssignee()}
        </Label>
      </If>
      <If
        when={!discarded() && host.can("tasks.confirmDraft")}
        else={
          <View
            style={{
              flexShrink: 0,
              paddingHorizontal: space[4],
              borderWidth: 1,
              borderColor: c().border,
              borderRadius: radius.sm,
            }}
          >
            <Label variant="caption" tone="faint">
              {uiText("draftDiscarded")}
            </Label>
          </View>
        }
      >
        <View
          style={{
            flexShrink: 0,
            paddingHorizontal: space[4],
            borderWidth: 1,
            borderColor: c().warning,
            borderRadius: radius.sm,
          }}
        >
          <Label variant="caption" tone="warningInk">
            {uiText("draftNeedsConfirming")}
          </Label>
        </View>
        {/* The draft's actions, as in the design: one
         * opens the form, and only the form's own confirm creates the
         * task; the other discards the draft, as the proposals' does. */}
        <Button
          label={uiText("editAndConfirm")}
          size={control.sm}
          controlRef={(node) => {
            input.onAction(node);
          }}
          onPress={() => {
            props.onReadDraft(item());
          }}
        />
        <Button
          label={uiText("discard")}
          size={control.sm}
          disabled={host.status() !== "open"}
          busy={busy()}
          onPress={() => void discard()}
        />
      </If>
    </>
  );
  return (
    <If when={item().kind === "task_draft"}>
      {/* Folded to one line, as a turn's process is: what it is, its
       * title, that it waits for you and the way to the form. */}
      <Card style={{ alignSelf: "stretch" }}>
        <If when={draftDispatch()}>
          {(label) => (
            <Label
              variant="caption"
              tone="muted"
              style={{
                paddingHorizontal: space[12],
                paddingTop: space[8],
              }}
            >
              {label()}
            </Label>
          )}
        </If>
        <Disclosure.Root open={cardIsOpen} onOpenChange={toggleCard}>
          {draftDescription() ? (
            <Disclosure.Trigger
              label={uiText("taskDraft")}
              style={draftHeadStyle}
            >
              {draftHead()}
            </Disclosure.Trigger>
          ) : (
            <View style={{ ...row, ...draftHeadStyle }}>{draftHead()}</View>
          )}
          <Disclosure.Content>
            <If when={draftDescription()}>
              <View
                style={{
                  padding: space[12],
                  borderTopWidth: 1,
                  borderColor: c().border,
                }}
              >
                <chatText.View
                  text={{
                    text: draftDescription(),
                    mentions: mentionRefs(),
                  }}
                  plugins={shown}
                  label={uiText("taskDraft")}
                />
              </View>
            </If>
          </Disclosure.Content>
        </Disclosure.Root>
      </Card>
    </If>
  );
}
