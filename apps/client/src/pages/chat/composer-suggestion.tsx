import {
  colors,
  Label,
  textFaces,
  densityDefaults,
  radius,
  space,
  weight,
} from "../../ui";
import type { MessageView } from "@yuki/client-contracts";
import { computed, effect, keymap, signal, View, type JSX } from "nsh";
import { defineExtension, RichEditorPlugin, setMeta } from "nsh/base";

import type { TextPlugin, EditorHandle } from "../../components/editor/plugin";

import type { useHost } from "../../services/host";
import { shortcuts } from "../../ui/behaviors";
import { overlayShowing } from "../../ui/behaviors/dismissable";

function empty(editor: EditorHandle): boolean {
  const blocks = editor.doc().content;
  return (
    blocks?.length === 1 &&
    blocks[0]?.type === "paragraph" &&
    (blocks[0].content?.length === undefined ||
      !Boolean(blocks[0].content?.length))
  );
}

/** The suggestion is a placeholder until accepted. Only Tab changes the document. */
export function replySuggestion(
  host: ReturnType<typeof useHost>,
  latest: () => MessageView | undefined,
): TextPlugin & { text: () => string | undefined } {
  const text = signal<string>();
  const dismissed = signal<string>();
  const handle = signal<EditorHandle>();
  const candidate = computed(
    () => {
      const editor = handle();
      if (
        editor?.focused() !== true ||
        !host.can("conversations.suggestReply") ||
        host.section("conversations", "replySuggestions") !== true ||
        host.status() !== "open" ||
        editor.composing() ||
        overlayShowing()
      ) {
        return;
      }
      editor.revision();
      if (!empty(editor)) {
        return;
      }
      const reply = latest();
      if (
        !reply ||
        reply.kind !== "message" ||
        reply.author !== "agent" ||
        reply.status !== "done" ||
        !reply.text ||
        dismissed() === reply.id
      ) {
        return;
      }
      return {
        conversationId: reply.conversationId,
        messageId: reply.id,
        revision: reply.revision,
      };
    },
    {
      equals: (a, b) =>
        a?.messageId === b?.messageId && a?.revision === b?.revision,
    },
  );

  const keys = new RichEditorPlugin("replySuggestion").captureKeys(
    [shortcuts.acceptSuggestion, "Escape"],
    (key) => {
      const editor = handle();
      const value = text();
      const reply = candidate();
      if (
        !editor ||
        value === undefined ||
        value === "" ||
        !reply ||
        editor.session.composing ||
        !empty(editor)
      ) {
        return false;
      }
      dismissed.set(reply.messageId);
      if (key === shortcuts.acceptSuggestion) {
        editor.session.run(setMeta("closeHistory$", true));
        editor.session.pasteText(value);
      }
      return true;
    },
  );

  return {
    name: "replySuggestion",
    text,
    editor: {
      extensions: [
        defineExtension({
          name: "replySuggestion",
          priority: 1025, // Below mentions and slash commands, above submitKeys.
          addProseMirrorPlugins: () => [keys],
        }),
      ],
      setup(editor) {
        handle.set(editor);
        effect(() => {
          const request = candidate();
          text.set(undefined);
          if (!request) {
            return;
          }
          // Skip transient empty states when switching tabs or starting to type.
          let active = true;
          const timer = setTimeout(() => {
            void host
              .call("conversations", "suggestReply", request)
              .then((result) => {
                if (active && result.text !== null && result.text !== "") {
                  text.set(result.text);
                }
              })
              .catch(() => {});
          }, 250);
          return (): void => {
            clearTimeout(timer);
            active = false;
          };
        });
        effect(() => {
          keys.capturing = (text() ?? "") !== "";
        });
      },
    },
  };
}

export function ReplySuggestion(props: {
  text: string;
  onHeight: (value: number) => void;
}): JSX.Element {
  const c = colors();
  const type = textFaces();
  const density = densityDefaults();
  return (
    <View
      testID="reply-suggestion"
      role="status"
      onLayout={({ bounds }) => {
        props.onHeight(bounds.size.height);
      }}
      style={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        paddingHorizontal: space[12],
        paddingTop: space[12],
        paddingBottom: space[8],
        flexDirection: "row",
        alignItems: "flex-start",
        gap: space[8],
        pointerEvents: "none",
      }}
    >
      <View
        style={{
          backgroundColor: c().selected,
          borderRadius: radius.sm,
          marginTop: space[2],
          marginLeft: space[4],
          paddingHorizontal: space[4],
          paddingVertical: space[2],
        }}
      >
        <Label variant="caption" tone="muted" weight={weight.medium}>
          {keymap.label(shortcuts.acceptSuggestion)}
        </Label>
      </View>
      <Label
        variant={density().editor}
        tone="muted"
        lines={3}
        style={{ flex: 1, lineHeight: type(density().editor).prose }}
      >
        {props.text}
      </Label>
    </View>
  );
}
