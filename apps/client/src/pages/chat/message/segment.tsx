import type { MessageModel } from "./model";
import type { ProcessSegment } from "../process-segments";
import { type JSX, signal, View } from "nsh";
import { uiText } from "../../../i18n";
import { showToast } from "../../../components/toast";
import { ReasoningPanel } from "../reasoning-panel";
import { row, space, opacity, focusRing, Label } from "../../../ui";

export function createSegmentRenderer(
  model: MessageModel,
): (segment: () => ProcessSegment, keys: () => number[]) => JSX.Element {
  const {
    host,
    item,
    props,
    c,
    stopping,
    lastSegmentId,
    isProcessOpen,
    setProcessSegmentOpen,
    hasSteps,
    process,
  } = model;
  const liveStatus = (): string => {
    const { status } = item();
    if (status === "queued") {
      return uiText("queued");
    }
    if (status === "stopping") {
      return uiText("stopping");
    }
    return status === "waiting_for_input"
      ? uiText("waitingForInput")
      : uiText("working");
  };
  const sendingNow = signal(false);
  /**
   * One queued reply, of the agent it is queued into, and the runtime can take that input back.
   * That agent is the one whose running reply this message is held by; a chat of one (an older
   * host's, which says no `activeReplyId`) has it as its only member.
   */
  const canSendNow = (): boolean => {
    if (item().status !== "queued" || item().replyToId === null) {
      return false;
    }
    const holder = props.members.find(
      (member) => member.activeReplyId === item().replyToId,
    );
    const activeSession = (
      holder ?? (props.members.length === 1 ? props.members[0] : undefined)
    )?.sessionId;
    if (
      activeSession === undefined ||
      activeSession === null ||
      activeSession === ""
    ) {
      return false;
    }
    return (
      host.section<{ canWithdraw: boolean } | null>(
        `sessions.${activeSession}`,
        "ledger",
      )?.canWithdraw === true
    );
  };
  async function sendQueued(): Promise<void> {
    const parent = item().replyToId;
    if (parent === null || parent === "" || sendingNow()) {
      return;
    }
    sendingNow.set(true);
    try {
      const result = await host.action(async () => {
        const reply = await host.call<{ landed: string }>(
          "conversations",
          "deliverNow",
          {
            conversationId: item().conversationId,
            messageId: parent,
          },
        );
        return reply;
      });
      if (result?.landed === "queued") {
        showToast({ title: uiText("sendNowHeld") });
      } else if (result === undefined || result.landed === "rejected") {
        showToast({ title: uiText("sendNowFailed") });
      }
    } finally {
      sendingNow.set(false);
    }
  }
  async function stopRun(): Promise<void> {
    stopping.set(true);
    const result = await host.action(async () => {
      const reply = await host.call("conversations", "stop", {
        conversationId: item().conversationId,
        messageId: item().id,
      });
      return reply;
    });
    if (result === undefined) {
      stopping.set(false);
    }
  }

  const renderProcessSegment = (
    segment: () => ProcessSegment,
    keys: () => number[],
  ): JSX.Element => {
    const live = (): boolean => lastSegmentId() === segment().id;
    return (
      <>
        <ReasoningPanel
          steps={() => segment().steps}
          open={() => isProcessOpen(keys())}
          onOpenChange={(next) => {
            setProcessSegmentOpen(keys(), next);
          }}
          live={live}
          status={liveStatus}
          stopBusy={() => stopping() && item().status !== "stopping"}
          stopDisabled={() => item().status === "stopping"}
          onStop={() => void stopRun()}
          onSendNow={canSendNow() ? () => void sendQueued() : undefined}
          sendNowBusy={sendingNow}
        />
        {/* Reserve the row before the first step so the answer stays put. */}
        <If when={live()}>
          <View
            style={{
              ...row,
              justifyContent: "flex-end",
              paddingRight: space[8],
              opacity: hasSteps() ? 1 : 0,
            }}
          >
            <View
              role="button"
              accessibilityLabel={uiText("processViewMore")}
              onPress={
                hasSteps()
                  ? (): void => {
                      process.set(true);
                    }
                  : undefined
              }
              hoverStyle={{ opacity: opacity.muted }}
              focusVisibleStyle={focusRing(c())}
              style={{ cursor: hasSteps() ? "pointer" : undefined }}
            >
              <Label variant="caption" tone="muted">
                {uiText("processViewMore")}
              </Label>
            </View>
          </View>
        </If>
      </>
    );
  };
  return renderProcessSegment;
}
