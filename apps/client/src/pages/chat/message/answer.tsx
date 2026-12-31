import {
  type JSX,
  createMotion,
  effect,
  reduceMotion,
  cleanup,
  View,
  type ViewRef,
  computed,
} from "nsh";
import {
  colors,
  space,
  WarningLine,
  row,
  Button,
  control,
  icon,
  focusRing,
  Label,
  weight,
  ActionLink,
} from "../../../ui";
import type { MessagePart } from "./model";
import { latestPlanOf, InlinePlan } from "./plan";
import { replyFailure } from "../reply-failure";
import { uiText } from "../../../i18n";
import { chatText } from "../../../components/editor";
import { CaptainReview } from "../captain-review";
import { messageTime } from "../message-time";
import { InsertedBlock } from "./inserts";

/** Streaming caret blink period. */
const CARET_BLINK_MS = 900;

/** 2px accent caret shown at the end of a streaming AI answer (steady under reduced motion). */
function StreamingCaret(): JSX.Element {
  const c = colors();
  const blink = createMotion();
  effect(() => {
    if (reduceMotion()) {
      blink.stop();
      blink.reset();
      return;
    }
    void blink.play({
      keyframes: { opacity: [1, 0.2, 1] },
      duration: CARET_BLINK_MS,
      easing: "easeInOut",
      iterations: "infinite",
    });
  });
  cleanup(() => {
    blink.stop();
  });
  return (
    <View
      testID="streaming-caret"
      style={{
        width: space[2],
        height: space[16],
        backgroundColor: c().blue,
        marginTop: space[2],
        ...(reduceMotion() ? {} : blink.style),
      }}
    />
  );
}
export function MessageAnswer(input: MessagePart): JSX.Element {
  const model = input.model;
  const {
    props,
    item,
    active,
    content,
    answer,
    review,
    c,
    report,
    openReport,
    stored,
    pluginsFor,
    minAnswerHeight,
    pieces,
    mentionRefs,
    sender,
  } = model;
  let reply: ViewRef | undefined = undefined;
  const activePlan = computed(() => latestPlanOf(content().steps));
  const failure = (): string => replyFailure(item(), props.sameFailureAsNext);

  return (
    <>
      <If when={activePlan()}>{(plan) => <InlinePlan items={plan()} />}</If>
      <If when={item().status === "failed" && !review()}>
        {/* A failed reply says why, as a warning line, with Retry when available; its time is
         * in the row above, with its name. */}
        <View style={{ gap: space[8], paddingHorizontal: space[2] }}>
          <WarningLine text={failure()} />
          <If when={props.onRetry}>
            <View style={row}>
              <Button
                label={uiText("retry")}
                icon="refresh"
                size={control.sm}
                iconSize={icon.sm}
                labelVariant="caption"
                style={{ gap: space[4], paddingHorizontal: space[8] }}
                onPress={() => props.onRetry?.()}
              />
            </View>
          </If>
        </View>
      </If>
      <If
        when={review()}
        else={
          <If when={answer()}>
            {(text) => (
              <View
                testID="reply-answer"
                ref={(node) => {
                  reply = node;
                }}
                onLayout={(event) => {
                  if (
                    active() &&
                    event.bounds.size.height > minAnswerHeight()
                  ) {
                    minAnswerHeight.set(event.bounds.size.height);
                  }
                }}
                style={{
                  paddingTop:
                    pieces().at(-1)?.type === "segment" ? space[2] : 0,
                  minHeight:
                    active() && minAnswerHeight() > 0
                      ? minAnswerHeight()
                      : undefined,
                }}
              >
                <If when={report()}>
                  {(header) => (
                    <ActionLink
                      openWith="app"
                      accessibilityLabel={header().title}
                      onPress={() => {
                        openReport(header().number);
                      }}
                      focusVisibleStyle={focusRing(c())}
                      hoverStyle={{ backgroundColor: c().selectedSoft }}
                      style={{
                        cursor: "pointer",
                        alignSelf: "flex-start",
                        maxWidth: "100%",
                      }}
                    >
                      <Label tone="blue" weight={weight.medium}>
                        {header().title}
                      </Label>
                    </ActionLink>
                  )}
                </If>
                <chatText.View
                  text={{
                    text: report()?.body ?? text(),
                    mentions: mentionRefs(),
                  }}
                  plugins={pluginsFor(item())}
                  streaming={active()}
                  label={uiText("replyOf", {
                    name: sender.accessibleName(),
                  })}
                  onSelectionChange={(event) =>
                    props.onSelectionChange?.(event, reply)
                  }
                />
                <If when={active()}>
                  <StreamingCaret />
                </If>
              </View>
            )}
          </If>
        }
      >
        {(items) => (
          <View style={{ gap: space[4] }}>
            <CaptainReview
              items={items()}
              time={messageTime(item().createdAt, false)}
              onPending={props.onPending}
            />
            {/* The card's time and its Insert are in the row above it, with the other
             * replies'. */}
            <InsertedBlock
              additions={props.additions}
              phone={props.phone}
              taskContext={props.taskContext}
              textOf={stored}
              pluginsFor={pluginsFor}
            />
          </View>
        )}
      </If>
    </>
  );
}
