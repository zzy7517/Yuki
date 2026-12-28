import { space } from "../../ui";
import { type JSX, View } from "nsh";
import { chatGutter } from "../tasks/reading-column";
import { follow } from "../../services/host";
import { questionStripMaxHeight } from "./question-card";
import { Question, PendingStrip, pendingStripHeight } from "./approvals";
import { QuestionDialog } from "./question-dialog";
import type { ConversationViewProps } from "./conversation-controller";

function FollowTask(props: { id: string }): null {
  follow(() => `tasks.${props.id}`);
  return null;
}

export function PendingQuestions(view: ConversationViewProps): JSX.Element {
  const {
    session: { phone },
    questions: { asking, offScreen, jumpTo, stripTasks },
    navigation: { panelHandlesWaiting },
  } = view.chat;
  return (
    <>
      {/* Reserve the strip while a question waits so scrolling never shifts the transcript. */}
      <If when={!phone() && asking().length > 0 && !panelHandlesWaiting()}>
        <View
          style={{
            height: pendingStripHeight + space[8],
            paddingHorizontal: space[16],
            paddingTop: space[8],
          }}
        >
          <If when={offScreen()}>
            {(item) => (
              <PendingStrip
                item={item()}
                more={asking().length - 1}
                onJump={(entry) => void jumpTo(entry)}
              />
            )}
          </If>
          <Each of={stripTasks()} key={(task) => task.id}>
            {(task) => <FollowTask id={task().id} />}
          </Each>
        </View>
      </If>
    </>
  );
}

export function StandaloneQuestions(view: ConversationViewProps): JSX.Element {
  const {
    session: { phone },
    questions: { questions },
  } = view.chat;
  return (
    <If when={questions().standalone.length > 0}>
      <View
        testID="conversation-questions"
        style={{
          gap: space[8],
          paddingTop: space[8],
          paddingHorizontal: phone() ? space[12] : chatGutter,
          flexShrink: 1,
          minHeight: 0,
          maxHeight: questionStripMaxHeight,
        }}
      >
        <Each of={questions().standalone} key={(entry) => entry.id}>
          {(entry) => <Question item={entry()} docked />}
        </Each>
      </View>
    </If>
  );
}

export function QuestionResponse(view: ConversationViewProps): JSX.Element {
  const {
    session: { phone },
    questions: { question, askingTasks, close, questionSourceOf, jumpTo },
  } = view.chat;
  return (
    <If when={question()}>
      {(item) => (
        <>
          {/* Its task may still be found while the dialog is open: it then offers to go there. */}
          <Each of={askingTasks(item())} key={(task) => task.id}>
            {(task) => <FollowTask id={task().id} />}
          </Each>
          <QuestionDialog
            item={item()}
            phone={phone()}
            onClose={() => {
              close();
            }}
            onSource={
              questionSourceOf(item())
                ? (): void => {
                    close();
                    void jumpTo(item());
                  }
                : undefined
            }
          />
        </>
      )}
    </If>
  );
}
