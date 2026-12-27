import type { MessagePart } from "./model";
import { type JSX, View } from "nsh";
import {
  type FlowSpeaker,
  speakerOfPiece,
  needsExecutorHeader,
  ProcessFlow,
} from "./flow";
import { messageTime } from "../message-time";
import { createSegmentRenderer } from "./segment";
import {
  row,
  control,
  space,
  Icon,
  icon,
  Label,
  weight,
  grow,
} from "../../../ui";
import { SenderIdentity } from "./sender";
import { hiddenUntilRevealed } from "../reveal";
import { InsertTrigger } from "./trigger";
import { TurnSteps } from "./turn-steps";

export function MessageProcess(input: MessagePart): JSX.Element {
  const model = input.model;
  const {
    hasFlow,
    pieces,
    stamp,
    active,
    item,
    props,
    replyName,
    replyRole,
    nameColor,
    actionsShown,
    hasSteps,
    inserts,
    progressNotes,
    detail,
    isProcessOpen,
    setProcessSegmentOpen,
    process,
    stored,
    pluginsFor,
    review,
    answer,
  } = model;
  /** Suppress the top header if the very first piece is an insert or progress report (which renders
   * its own header) so there is never a blank header above it. */
  const showTopHeader = (): boolean => {
    if (!hasFlow()) {
      return true;
    }
    const first = pieces().at(0);
    return first === undefined || first.type === "segment";
  };
  const speakerBeforeAnswer = (): FlowSpeaker => {
    if (!hasFlow()) {
      return showTopHeader() ? "executor" : "none";
    }
    const last = pieces().at(-1);
    if (last !== undefined) {
      return speakerOfPiece(last);
    }
    return showTopHeader() ? "executor" : "none";
  };
  const showAnswerHeader = (): boolean =>
    needsExecutorHeader(
      speakerBeforeAnswer(),
      props.taskContext?.isTask === true,
    );
  const answerHeaderStamp = (): string | undefined => {
    if (speakerBeforeAnswer() === "none") {
      return stamp();
    }
    return !active() && item().updatedAt > 0
      ? messageTime(item().updatedAt, props.phone)
      : undefined;
  };
  const renderProcessSegment = createSegmentRenderer(model);
  return (
    <>
      {/* Who said it and when. Copy and fork follow the reply. The actions
       * show on hover, always on touch and in a narrow layout, and the keyboard reaches
       * them (reveal.ts); a failed reply has its own retry under why it failed. */}
      <If when={showTopHeader()}>
        <View
          testID="reply-meta"
          style={{ ...row, minHeight: control.md, gap: space[8] }}
        >
          <If
            when={props.captain !== true ? item().agentId : undefined}
            else={
              <If when={item().data.nativeChild === true}>
                <View style={{ ...row, gap: space[4], minWidth: 0 }}>
                  <Icon name="gitBranch" size={icon.sm} tone="muted" />
                  <Label
                    variant="small"
                    weight={weight.medium}
                    lines={1}
                    style={{ flexShrink: 1, minWidth: 0 }}
                  >
                    {replyName()}
                  </Label>
                </View>
              </If>
            }
          >
            {(agentId) => (
              <SenderIdentity
                agentId={agentId()}
                name={replyName}
                role={replyRole}
                color={nameColor}
              />
            )}
          </If>
          <If when={item().createdAt > 0 || props.taskStartedAt}>
            <Label variant="caption" tone="muted" lines={1}>
              {stamp()}
            </Label>
          </If>
          <View style={grow} />
          <If when={props.canInsert || props.inserting}>
            <View style={hiddenUntilRevealed(actionsShown())}>
              <InsertTrigger
                canInsert={props.canInsert}
                inserting={props.inserting}
                align="end"
                onInsert={props.onInsert}
                onInsertClose={props.onInsertClose}
                insertPanel={props.insertPanel}
              />
            </View>
          </If>
        </View>
      </If>
      <If
        when={active()}
        else={
          <If
            when={
              hasSteps() || inserts().length > 0 || progressNotes().length > 0
            }
          >
            <TurnSteps
              detail={detail}
              pieces={pieces()}
              phone={props.phone}
              taskContext={props.taskContext}
              initialSpeaker={() => (showTopHeader() ? "executor" : "none")}
              initialStamp={stamp}
              renderResumedHeader={(headerStamp) => (
                <View
                  testID="reply-resumed-meta"
                  style={{ ...row, minHeight: control.md, gap: space[8] }}
                >
                  <If
                    when={props.captain !== true ? item().agentId : undefined}
                  >
                    {(agentId) => (
                      <SenderIdentity
                        agentId={agentId()}
                        name={replyName}
                        role={replyRole}
                        color={nameColor}
                      />
                    )}
                  </If>
                  <If when={headerStamp}>
                    {(text) => (
                      <Label variant="caption" tone="muted" lines={1}>
                        {text()}
                      </Label>
                    )}
                  </If>
                </View>
              )}
              isSegmentOpen={isProcessOpen}
              onSegmentOpenChange={setProcessSegmentOpen}
              onViewMore={
                props.readOnly === true
                  ? undefined
                  : (): void => {
                      process.set(true);
                    }
              }
              textOf={stored}
              pluginsFor={pluginsFor}
            />
          </If>
        }
      >
        {/* Public notes and inserts separate collapsed processes. Only the last keeps Stop and View more. */}
        <ProcessFlow
          pieces={pieces()}
          phone={props.phone}
          taskContext={props.taskContext}
          initialSpeaker={() => (showTopHeader() ? "executor" : "none")}
          initialStamp={stamp}
          renderResumedHeader={(headerStamp) => (
            <View
              testID="reply-resumed-meta"
              style={{ ...row, minHeight: control.md, gap: space[8] }}
            >
              <If when={props.captain !== true ? item().agentId : undefined}>
                {(agentId) => (
                  <SenderIdentity
                    agentId={agentId()}
                    name={replyName}
                    role={replyRole}
                    color={nameColor}
                  />
                )}
              </If>
              <If when={headerStamp}>
                {(text) => (
                  <Label variant="caption" tone="muted" lines={1}>
                    {text()}
                  </Label>
                )}
              </If>
              <View style={grow} />
              <If
                when={!showTopHeader() && (props.canInsert || props.inserting)}
              >
                <View style={hiddenUntilRevealed(actionsShown())}>
                  <InsertTrigger
                    canInsert={props.canInsert}
                    inserting={props.inserting}
                    align="end"
                    onInsert={props.onInsert}
                    onInsertClose={props.onInsertClose}
                    insertPanel={props.insertPanel}
                  />
                </View>
              </If>
            </View>
          )}
          textOf={stored}
          pluginsFor={pluginsFor}
          segment={renderProcessSegment}
        />
      </If>
      <If
        when={
          showAnswerHeader() &&
          ((item().status === "failed" && !review()) ||
            (!review() && Boolean(answer())))
        }
      >
        <View
          testID="reply-resumed-meta"
          style={{ ...row, minHeight: control.md, gap: space[8] }}
        >
          <If when={props.captain !== true ? item().agentId : undefined}>
            {(agentId) => (
              <SenderIdentity
                agentId={agentId()}
                name={replyName}
                role={replyRole}
                color={nameColor}
              />
            )}
          </If>
          <If when={answerHeaderStamp()}>
            {(text) => (
              <Label variant="caption" tone="muted" lines={1}>
                {text()}
              </Label>
            )}
          </If>
        </View>
      </If>
    </>
  );
}
