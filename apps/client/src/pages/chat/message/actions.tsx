import type { MessagePart } from "./model";
import { type JSX, signal, computed, Clipboard } from "nsh";
import { showToast } from "../../../components/toast";
import { uiText } from "../../../i18n";
import { problemText } from "../../../services/problem-text";
import { replyFileReferences } from "../workspace-links";
import {
  MessageActions as ActionBar,
  space,
  Button,
  control,
  icon,
  ActionMenu,
  ActionItem,
} from "../../../ui";
import { hiddenUntilRevealed } from "../reveal";
import { MessageFork } from "./fork";

export function MessageActions(input: MessagePart): JSX.Element {
  const model = input.model;
  const { host, item, props, actionsShown, review, active, answer, report } =
    model;
  const savingMessageArtifact = signal(false);
  async function saveReplyAsArtifact(): Promise<void> {
    const text = answer()?.trim();
    if (
      savingMessageArtifact() ||
      text === undefined ||
      text === "" ||
      !host.can("artifacts.createFromMessage")
    ) {
      return;
    }
    savingMessageArtifact.set(true);
    try {
      const result = await host.call("artifacts", "createFromMessage", {
        conversationId: item().conversationId,
        messageId: item().id,
        content: text,
      });
      showToast({
        title: uiText("artifactSavedFromWidget"),
        action: props.onOpenArtifact
          ? {
              label: uiText("artifactOpen"),
              onPress: (): void =>
                props.onOpenArtifact?.({
                  artifactId: result.artifact.id,
                  title: result.artifact.title,
                  kind: result.artifact.kind,
                  version: result.version.version,
                  mode: "preview",
                }),
            }
          : undefined,
      });
    } catch (error) {
      showToast({
        title: uiText("artifactSaveFailed"),
        body: problemText(error),
        tone: "red",
      });
    } finally {
      savingMessageArtifact.set(false);
    }
  }
  const openableFileRefs = computed(() => {
    if (
      !props.onOpenFileInCenter ||
      review() ||
      active() ||
      item().status === "failed"
    ) {
      return [];
    }
    const body = report()?.body ?? answer() ?? "";
    return body ? replyFileReferences(body) : [];
  });
  const singleOpenableFileRef = computed(() => {
    const list = openableFileRefs();
    return list.length === 1 ? list[0] : undefined;
  });

  return (
    <ActionBar
      testID="reply-actions"
      style={{
        marginHorizontal: 0,
        gap: space[4],
        ...hiddenUntilRevealed(actionsShown()),
      }}
    >
      <If
        when={
          !review() &&
          !active() &&
          (answer() ?? "") !== "" &&
          item().status !== "failed"
        }
      >
        <Button
          label={uiText("copy")}
          icon="copy"
          iconOnly
          tooltip={uiText("copy")}
          tone="ghost"
          size={control.sm}
          iconSize={icon.sm}
          labelVariant="caption"
          labelTone="muted"
          style={{ gap: space[4], paddingHorizontal: space[4] }}
          onPress={() =>
            void host.action(async () => {
              const value = answer();
              if (value === undefined || value === "") {
                return;
              }
              await Clipboard.writeText(value);
              showToast({ title: uiText("copied") });
            })
          }
        />
        <If
          when={
            props.readOnly !== true &&
            item().author === "agent" &&
            item().status === "done" &&
            Boolean(answer()?.trim()) &&
            host.can("artifacts.createFromMessage")
          }
        >
          <Button
            label={uiText("artifactSaveMessage")}
            icon="artifact"
            iconOnly
            iconTestID={`save-message-artifact-${item().id}`}
            tooltip={uiText("artifactSaveMessage")}
            tone="ghost"
            size={control.sm}
            iconSize={icon.sm}
            labelTone="muted"
            busy={savingMessageArtifact()}
            disabled={savingMessageArtifact()}
            onPress={() => void saveReplyAsArtifact()}
          />
        </If>
        <If when={Boolean(props.onOpenFileInCenter)}>
          <>
            <If when={singleOpenableFileRef()}>
              {(ref) => (
                <Button
                  label={uiText("centerOpenFileInTab", {
                    path: ref().path,
                  })}
                  tooltip={uiText("centerOpenFileInTab", {
                    path: ref().path,
                  })}
                  icon="external"
                  iconOnly
                  tone="ghost"
                  size={control.sm}
                  iconSize={icon.sm}
                  labelTone="muted"
                  onPress={() => props.onOpenFileInCenter?.(ref())}
                />
              )}
            </If>
            <If when={openableFileRefs().length > 1}>
              <ActionMenu
                label={uiText("centerOpenInTab")}
                icon="external"
                iconSize={icon.sm}
                triggerStyle={{
                  height: control.sm,
                  minWidth: control.sm,
                  paddingHorizontal: space[4],
                }}
              >
                <Each
                  of={openableFileRefs()}
                  key={(ref) => `${ref.path}:${ref.line ?? ""}`}
                >
                  {(ref) => (
                    <ActionItem
                      label={
                        ref().line !== undefined
                          ? `${ref().path}:${ref().line}`
                          : ref().path
                      }
                      onSelect={() => props.onOpenFileInCenter?.(ref())}
                    />
                  )}
                </Each>
              </ActionMenu>
            </If>
          </>
        </If>
      </If>
      <MessageFork model={model} />
    </ActionBar>
  );
}
