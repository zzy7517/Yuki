import { Button, Label, row, control, space } from "../../ui";
import type { MessageView } from "@yuki/client-contracts";
import { pasteBlocksOf } from "@yuki/client-contracts/composer-draft";
import { effect, untracked, View, type JSX } from "nsh";
import { focus } from "nsh/base";
import { useFocusArea } from "../../app/focus-areas";

import {
  chatText,
  draft,
  limit,
  serialize,
  submitKeys,
} from "../../components/editor";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { overlayShowing } from "../../ui/behaviors/dismissable";
import type { RewindDraft } from "./composer-draft";
import { ComposerEditorCard } from "./composer-editor-host";

/** Rewind changes only the text of the selected row. The host retains that row's files. */
export function RewindComposer(props: {
  entry: RewindDraft;
  name: string;
  active: boolean;
  blocked: boolean;
  onRewind?:
    | ((message: MessageView, text: string) => Promise<boolean>)
    | undefined;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const entry = props.entry;
  const { message, sending } = entry;
  const out = serialize();
  const limits = limit();
  const cancel = (): void => {
    if (!sending()) {
      props.onClose();
    }
  };
  const editor = chatText.createEditor({
    doc:
      entry.doc ??
      chatText.read({
        text: message.text,
        blocks: pasteBlocksOf(message.data, message.text),
      }),
    plugins: [
      submitKeys({
        onSubmit: () => void submit(),
        escape: () => (overlayShowing() ? undefined : cancel),
      }),
      draft({
        save: (doc) => {
          entry.doc = doc;
        },
      }),
      limits,
      out,
    ],
  });
  const canFocus = (): boolean => props.active && !props.blocked && !sending();
  if (untracked(canFocus)) {
    editor.session.run(focus("end"));
  }
  effect(() => {
    if (!props.active) {
      return;
    }
    untracked(() => {
      useFocusArea({
        id: "composer",
        focus: () => {
          if (canFocus()) {
            editor.focus();
          }
        },
        focused: () => editor.focused(),
      });
    });
  });
  const canSend = (): boolean =>
    !props.blocked &&
    !!props.onRewind &&
    !sending() &&
    !editor.composing() &&
    !limits.tooLong() &&
    !out.state().blank &&
    host.status() === "open";
  async function submit(): Promise<void> {
    const rewind = props.onRewind;
    if (!rewind || !canSend()) {
      return;
    }
    sending.set(true);
    try {
      if (await rewind(message, out.read().text)) {
        props.onClose();
      }
    } finally {
      sending.set(false);
    }
  }
  return (
    <View
      testID="conversation-composer"
      style={{ padding: space[12], gap: space[8] }}
    >
      <View testID="rewind-banner" style={{ ...row, gap: space[8] }}>
        <Label variant="small" tone="muted" style={{ flex: 1 }}>
          {uiText("rewindEditing")}
        </Label>
        <Button
          label={uiText("cancel")}
          exit
          tone="ghost"
          size={control.sm}
          disabled={sending()}
          onPress={cancel}
        />
      </View>
      <ComposerEditorCard
        editor={editor}
        name={props.name}
        editable={!props.blocked && !sending()}
        offline={false}
        initialFocus={canFocus()}
        actions={
          <View
            style={{ ...row, padding: space[8], justifyContent: "flex-end" }}
          >
            <If when={limits.tooLong()}>
              <Label variant="caption" tone="warning" style={{ flex: 1 }}>
                {uiText("composerTooLong")}
              </Label>
            </If>
            <Button
              label={uiText("send")}
              icon="arrowUp"
              iconOnly
              tone="primary"
              size={control.lg}
              busy={sending()}
              disabled={!canSend()}
              onPress={() => void submit()}
            />
          </View>
        }
      />
    </View>
  );
}
