import type {
  ConversationResults,
  TaskBoardSettings,
  TaskResults,
} from "@yuki/client-contracts";
import { type JSX, signal, View } from "nsh";
import {
  Button,
  Field,
  Label,
  Modal,
  row,
  SmoothScroll,
} from "../../components";
import { showToast } from "../../components/toast";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";

export interface SubtaskTarget {
  conversationId: string;
  agentId: string;
  phone: boolean;
  canAsk: boolean;
  onOpen: (id: string) => void;
}

export function QuickSubtask(props: { target: SubtaskTarget }): JSX.Element {
  const host = useHost();
  const opened = signal<string | null>(null);
  return (
    <>
      <Button
        testID="composer-new-subtask"
        icon="plus"
        iconSize={icon.sm}
        label={uiText("newSubtask")}
        labelVariant="caption"
        size={control.sm}
        labelTone="muted"
        hoverTone="ink"
        tone="ghost"
        disabled={host.state().status !== "open"}
        onPress={() => {
          opened.set(props.target.agentId);
        }}
      />
      <If when={opened()}>
        {(agent) => (
          <SubtaskDialog
            target={props.target}
            expectedAgentId={agent()}
            onClose={() => {
              opened.set(null);
            }}
          />
        )}
      </If>
    </>
  );
}

type Method = "direct" | "agent";

function SubtaskDialog(props: {
  target: SubtaskTarget;
  expectedAgentId: string;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const text = signal("");
  const busy = signal<Method | null>(null);
  const failure = signal("");
  const autoCreate = (): boolean =>
    host.section<TaskBoardSettings>("tasks", "settings")
      ?.createTasksDirectly === true;
  const ready = (): boolean =>
    !busy() &&
    Boolean(text().trim()) &&
    host.state().status === "open" &&
    host.can("tasks.createSubtask");
  // A missing response may still mean the host wrote the task or message.
  let retry: { method: Method; description: string; id: string } | null = null;
  async function submit(method: Method): Promise<void> {
    if (!ready() || (method === "agent" && !props.target.canAsk)) {
      return;
    }
    const description = text().trim();
    const { conversationId, onOpen } = props.target;
    const target = { conversationId, expectedAgentId: props.expectedAgentId };
    if (retry?.method !== method || retry.description !== description) {
      retry = { method, description, id: crypto.randomUUID() };
    }
    busy.set(method);
    failure.set("");
    try {
      if (method === "agent") {
        const result = await host.call<ConversationResults["send"]>(
          "conversations",
          "send",
          {
            ...target,
            mode: "steer",
            clientId: retry.id,
            text: uiText("subtaskPrompt", { request: description }),
          },
        );
        if (result.nobody) {
          failure.set(uiText("subtaskNoAgent"));
          return;
        }
        showToast({ title: uiText("subtaskSent") });
      } else {
        const { task } = await host.call<TaskResults["createSubtask"]>(
          "tasks",
          "createSubtask",
          {
            ...target,
            description,
            clientMutationId: retry.id,
          },
        );
        showToast({
          title: uiText("subtaskCreated", { number: task.number }),
          action: {
            label: uiText("view"),
            onPress: () => {
              onOpen(task.id);
            },
          },
        });
      }
      props.onClose();
    } catch (error) {
      failure.set(problemText(error, host.names));
    } finally {
      busy.set(null);
    }
  }
  return (
    <Modal
      title={uiText("newSubtask")}
      phone={props.target.phone}
      sheet={props.target.phone}
      overPhoneNavigation
      compact={!props.target.phone}
      dismissible={!busy()}
      onClose={props.onClose}
    >
      <SmoothScroll
        style={{ flexShrink: 1 }}
        contentStyle={{
          padding: props.target.phone ? space[16] : 0,
          paddingTop: space[12],
          gap: space[12],
        }}
      >
        <Field
          autoFocus
          multiline
          label={uiText("subtaskRequest")}
          placeholder={uiText("subtaskPlaceholder")}
          readonly={Boolean(busy())}
          value={text()}
          onChange={(value) => {
            text.set(value);
            failure.set("");
          }}
          style={{ height: control.lg * 3, padding: space[12] }}
        />
        <Label variant="small" tone="muted">
          {uiText("subtaskDirectHint")}
        </Label>
        <If when={failure()}>
          <View role="alert">
            <Label variant="small" tone="red">
              {failure()}
            </Label>
          </View>
        </If>
        <View
          style={{
            ...row,
            flexWrap: "wrap",
            justifyContent: "flex-end",
            gap: space[8],
          }}
        >
          <Button
            label={uiText("subtaskDirect")}
            tone={props.target.canAsk ? "plain" : "primary"}
            disabled={!ready()}
            busy={busy() === "direct"}
            onPress={() => void submit("direct")}
          />
          <If when={props.target.canAsk}>
            <Button
              label={uiText(autoCreate() ? "subtaskAsk" : "subtaskDraft")}
              tone="primary"
              disabled={!ready()}
              busy={busy() === "agent"}
              onPress={() => void submit("agent")}
            />
          </If>
        </View>
      </SmoothScroll>
    </Modal>
  );
}
