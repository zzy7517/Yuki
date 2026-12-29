import { colorScheme, mount, signal, View, type JSX } from "nsh";
import { palette } from "../../src/components";
import { MessageDraft } from "../../src/pages/chat/message/draft";
import { createMessageModel } from "../../src/pages/chat/message/model";
import { TaskDraftDetail } from "../../src/pages/chat/task-draft-detail";
import {
  PhoneTaskList,
  TabletTaskList,
  TaskTableRow,
} from "../../src/pages/tasks/list";
import { NewTask } from "../../src/pages/tasks/new-task";
import { TaskSummary } from "../../src/pages/tasks/status";
import { Button, Fonts, Palette, Screen } from "../../src/ui";
import {
  createSurfacesHost,
  Host,
  makeDraftMessage,
  noop,
  singleTask,
  swarmTask,
} from "./task-swarm-surfaces-data";

type DraftMessage = ReturnType<typeof makeDraftMessage>;
const fixtureColors = () => palette(colorScheme());

function DraftRow(props: {
  message: DraftMessage;
  onReadDraft: (item: DraftMessage) => void;
}): JSX.Element {
  const open = signal(false);
  const model = createMessageModel({
    item: props.message,
    additions: [],
    canInsert: false,
    onInsert: noop,
    phone: false,
    members: [],
    onReadDraft: props.onReadDraft,
    registerAction: () => noop,
  });
  return (
    <MessageDraft
      model={model}
      onAction={noop}
      cardIsOpen={open}
      toggleCard={() => {
        open.set(!open());
      }}
    />
  );
}

function Fixture(): JSX.Element {
  const fonts = signal({ interface: "", mono: "" });
  const detailDraft = signal<DraftMessage | undefined>();
  const showNewTask = signal(false);
  const host = createSurfacesHost();
  const swarmDraftMsg = makeDraftMessage(
    "m-swarm",
    "Refactor billing",
    "swarm",
  );
  const singleDraftMsg = makeDraftMessage("m-single", "Update docs", "single");

  return (
    <Palette.Provider value={fixtureColors}>
      <Fonts.Provider value={fonts}>
        <Screen.Provider value={() => "desktop"}>
          <Host.Provider value={host}>
            <View style={{ flex: 1, gap: 8, padding: 8 }}>
              <View style={{ flexDirection: "row", gap: 8 }}>
                <Button
                  label="Open swarm draft detail"
                  onPress={() => {
                    detailDraft.set(swarmDraftMsg);
                  }}
                />
                <Button
                  label="Open single draft detail"
                  onPress={() => {
                    detailDraft.set(singleDraftMsg);
                  }}
                />
                <Button
                  label="Open new task"
                  onPress={() => {
                    showNewTask.set(true);
                  }}
                />
              </View>
              <DraftRow
                message={swarmDraftMsg}
                onReadDraft={(item) => {
                  detailDraft.set(item);
                }}
              />
              <DraftRow
                message={singleDraftMsg}
                onReadDraft={(item) => {
                  detailDraft.set(item);
                }}
              />
              <TaskSummary
                task={swarmTask}
                open={false}
                onToggle={noop}
                controlRef={noop}
                onPress={noop}
              />
              <TaskSummary
                task={singleTask}
                open={false}
                onToggle={noop}
                controlRef={noop}
                onPress={noop}
              />
              <TaskTableRow item={swarmTask} layout="desktop" onOpen={noop} />
              <TaskTableRow item={singleTask} layout="desktop" onOpen={noop} />
              <View style={{ height: 120 }}>
                <TabletTaskList tasks={[swarmTask, singleTask]} onOpen={noop} />
              </View>
              <View style={{ height: 160 }}>
                <PhoneTaskList tasks={[swarmTask, singleTask]} onOpen={noop} />
              </View>
              <If when={detailDraft()}>
                {(msg) => (
                  <TaskDraftDetail
                    message={msg()}
                    projectNames={["site"]}
                    phone={false}
                    onClose={() => {
                      detailDraft.set(undefined);
                    }}
                  />
                )}
              </If>
              <If when={showNewTask()}>
                <NewTask
                  phone={false}
                  projectId="p-site"
                  onOpen={noop}
                  onClose={() => {
                    showNewTask.set(false);
                  }}
                />
              </If>
            </View>
          </Host.Provider>
        </Screen.Provider>
      </Fonts.Provider>
    </Palette.Provider>
  );
}

mount(() => <Fixture />);
