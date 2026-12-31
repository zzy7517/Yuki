import { floatingGlass } from "../../ui/glass";
import {
  colors,
  border,
  opacity,
  radius,
  space,
  shadow,
  focusRing,
} from "../../ui";
import type { MessageView } from "@yuki/client-contracts";
import { type DocNode, isBlankDoc } from "@yuki/client-contracts/composer-doc";
import type {
  MenuArtifact,
  MenuItem,
  MenuMember,
  MenuTask,
} from "@yuki/client-contracts/composer-menu";

import {
  computed,
  effect,
  type JSX,
  keyboardFrame,
  platform,
  signal,
  untracked,
  View,
  windowSize,
  cleanup,
} from "nsh";
import { defineExtension, focus, RichEditorPlugin } from "nsh/base";
import { useFocusArea } from "../../app/focus-areas";

import {
  attachment,
  chatText,
  draft,
  limit,
  mention,
  quote,
  serialize,
  submitKeys,
} from "../../components/editor";

import type { TextPlugin, EditorHandle } from "../../components/editor/plugin";

import { uiText } from "../../i18n";
import type { useHost } from "../../services/host";
import { overlayShowing } from "../../ui/behaviors/dismissable";
import type { openComposerDraft } from "./composer-draft";
import { useComposerTypingGuard } from "./composer-typing-guard";
import { replySuggestion, ReplySuggestion } from "./composer-suggestion";

type Host = ReturnType<typeof useHost>;
type DraftStore = ReturnType<typeof openComposerDraft>;

/** The editor's padding: comfortable inset inside the floating composer card. */
export const editorPad = { top: space[12], bottom: space[8], left: space[12] };

/**
 * Captures `ArrowUp` ONLY when the composer is a single blank paragraph, not composing,
 * no overlay is open, and a queued/held message is available to pull back into the editor.
 * Runs at priority 950 (below `mentionSuggestion` 1100 and `submitKeys` 1000) so mention
 * navigation and multiline cursor movement are never intercepted.
 */
function isSingleEmptyParagraph(doc: DocNode): boolean {
  return isBlankDoc(doc) && (doc.content?.length ?? 0) <= 1;
}

function queueRecallKey(options: {
  canPull: () => boolean;
  onPull: () => void;
}): TextPlugin {
  let handle: EditorHandle | undefined;
  const arrowUp = new RichEditorPlugin("composerQueueRecall").captureKeys(
    ["ArrowUp"],
    () => {
      if (!handle || handle.session.composing || handle.composing()) {
        return;
      }
      if (!isSingleEmptyParagraph(handle.doc())) {
        return;
      }
      if (options.canPull()) {
        options.onPull();
      }
    },
  );
  return {
    name: "composerQueueRecall",
    editor: {
      extensions: [
        defineExtension({
          name: "composerQueueRecall",
          priority: 950,
          addProseMirrorPlugins: () => [arrowUp],
        }),
      ],
      setup(editor) {
        handle = editor;
        effect(() => {
          editor.revision();
          arrowUp.capturing =
            !editor.composing() &&
            isSingleEmptyParagraph(editor.doc()) &&
            options.canPull();
        });
      },
    },
  };
}

function slashKeyPlugin(options: {
  canNavigate: () => boolean;
  canEnter: () => boolean;
  canTab: () => boolean;
  canEscape: () => boolean;
  onMove: (delta: -1 | 1) => void;
  onPick: () => void;
  onEscape: () => void;
}): TextPlugin {
  let handle: EditorHandle | undefined;
  const ready = (): boolean =>
    Boolean(
      handle &&
        !handle.session.composing &&
        !handle.composing() &&
        !overlayShowing(),
    );
  const bindings: readonly {
    plugin: RichEditorPlugin;
    guard: () => boolean;
  }[] = [
    {
      guard: options.canNavigate,
      plugin: new RichEditorPlugin("composerSlashNav").captureKeys(
        ["ArrowUp", "ArrowDown"],
        (key) => {
          if (ready() && options.canNavigate()) {
            options.onMove(key === "ArrowUp" ? -1 : 1);
          }
        },
      ),
    },
    {
      guard: options.canEnter,
      plugin: new RichEditorPlugin("composerSlashEnter").captureKeys(
        ["Enter"],
        () => {
          if (ready() && options.canEnter()) {
            options.onPick();
          }
        },
      ),
    },
    {
      guard: options.canTab,
      plugin: new RichEditorPlugin("composerSlashTab").captureKeys(
        ["Tab"],
        () => {
          if (ready() && options.canTab()) {
            options.onPick();
          }
        },
      ),
    },
    {
      guard: options.canEscape,
      plugin: new RichEditorPlugin("composerSlashEscape").captureKeys(
        ["Escape"],
        () => {
          if (ready() && options.canEscape()) {
            options.onEscape();
          }
        },
      ),
    },
  ];
  return {
    name: "composerSlashKeys",
    editor: {
      extensions: [
        defineExtension({
          name: "composerSlashKeys",
          // Below mentionSuggestion (1100), above submitKeys (1000).
          priority: 1050,
          addProseMirrorPlugins: () => bindings.map((entry) => entry.plugin),
        }),
      ],
      setup(editor) {
        handle = editor;
        effect(() => {
          editor.revision();
          const idle = !editor.composing() && !overlayShowing();
          for (const entry of bindings) {
            entry.plugin.capturing = idle && entry.guard();
          }
        });
      },
    },
  };
}

export interface ComposerEditorHostOptions {
  host: Host;
  store: DraftStore;
  conversationId: string;
  active: () => boolean;
  deferFocus: () => boolean;
  autoFocus: () => boolean;
  blocked: () => boolean;
  suggestionSource: () => MessageView | undefined;
  group: () => boolean;
  tablet: () => boolean;
  hasTaskTabs?: (() => boolean) | undefined;
  mentionMembers?: () => MenuMember[];
  files: () => readonly string[];
  artifacts: () => readonly MenuArtifact[];
  onFiles: () => void;
  onArtifacts: () => void;
  tasks: () => readonly MenuTask[];
  describe: (item: MenuItem) => string;
  onSubmit: () => void;
  escape: (ctx: { isBlank: () => boolean }) => (() => void) | undefined;
  canPullHeld: () => boolean;
  onPullHeld: () => void;
  slashKeys?:
    | {
        canNavigate: () => boolean;
        canEnter: () => boolean;
        canTab: () => boolean;
        canEscape: () => boolean;
        onMove: (delta: -1 | 1) => void;
        onPick: () => void;
        onEscape: () => void;
      }
    | undefined;
}

/**
 * Owns the composer's `RichEditor` lifecycle, plugins, focus-area integration,
 * empty-box queue recall (`ArrowUp`), and typing/IME focus guard (`useComposerTypingGuard`).
 */
export function useComposerEditorHost(options: ComposerEditorHostOptions) {
  const { host, store, conversationId } = options;
  const uploads = store.uploads(host, conversationId);
  const files$ = attachment({ uploads, blocked: options.blocked });
  const limits = limit();
  const out = serialize(uploads);
  const quotes = quote();
  const canFocus = (): boolean =>
    options.active() && !options.deferFocus() && !options.blocked();
  const suggestion = replySuggestion(host, () =>
    canFocus() ? options.suggestionSource() : undefined,
  );
  const draftPlugin = draft({
    save: (doc) => {
      void store.edit({ doc });
    },
    flush: () => void store.flush(),
  });
  const typingGuard = useComposerTypingGuard({
    initialDeferFocus: untracked(options.deferFocus),
  });

  // Upload states change without the document changing: re-read them for the Send button.
  effect(() => {
    store.states();
    out.refresh();
  });

  let programmaticEditDepth = 0;

  const isBlank = (): boolean => out.state().blank && out.state().files === 0;

  const editor = chatText.createEditor({
    doc: untracked(() => store.doc()),
    plugins: [
      ...(options.slashKeys ? [slashKeyPlugin(options.slashKeys)] : []),
      suggestion,
      submitKeys({
        onSubmit: options.onSubmit,
        escape: () => options.escape({ isBlank }),
      }),
      queueRecallKey({
        canPull: () => !overlayShowing() && isBlank() && options.canPullHeld(),
        onPull: options.onPullHeld,
      }),
      mention({
        members: () =>
          options.group() ? (options.mentionMembers?.() ?? []) : [],
        files: options.files,
        artifacts: options.artifacts,
        onFiles: options.onFiles,
        onArtifacts: options.onArtifacts,
        tasks: options.tasks,
        groupId: conversationId,
        describe: options.describe,
        wide: options.tablet,
      }),
      files$,
      draftPlugin,
      limits,
      quotes,
      out,
    ],
  });

  function runProgrammaticEdit<T>(fn: () => T): T {
    programmaticEditDepth++;
    try {
      return fn();
    } finally {
      programmaticEditDepth--;
    }
  }

  function clearProgrammatically(): void {
    runProgrammaticEdit(() => {
      editor.clear();
    });
  }

  function setDocProgrammatically(doc: DocNode): void {
    runProgrammaticEdit(() => {
      editor.setDoc(doc);
    });
  }

  // Sync typing & IME activity into the shared guard without introducing any controlled round-trip.
  effect(() => {
    typingGuard.setComposing(editor.composing());
  });
  effect(() => {
    typingGuard.setFocused(editor.focused());
  });
  let lastRevision = untracked(editor.revision);
  effect(() => {
    const rev = editor.revision();
    if (rev === lastRevision) {
      return;
    }
    lastRevision = rev;
    if (
      programmaticEditDepth === 0 &&
      (untracked(editor.focused) || untracked(editor.composing))
    ) {
      typingGuard.noteKeystroke();
    }
  });

  // Guard editor focus when an approval/question card arrives while typing or composing.
  effect(() => {
    const defer = options.deferFocus();
    untracked(() => {
      typingGuard.onDeferFocusChange(
        defer,
        () => {
          if (options.active() && !options.blocked()) {
            editor.focus();
          }
        },
        editor.focused,
      );
    });
  });

  // Flush debounced draft writes when leaving the editor or switching away from this chat.
  let wasFocused = untracked(editor.focused);
  effect(() => {
    const nowFocused = editor.focused();
    if (wasFocused && !nowFocused) {
      untracked(() => {
        draftPlugin.flush();
      });
    }
    wasFocused = nowFocused;
  });
  let wasActive = untracked(options.active);
  effect(() => {
    const nowActive = options.active();
    if (wasActive && !nowActive) {
      untracked(() => {
        draftPlugin.flush();
      });
    }
    wasActive = nowActive;
  });

  // The page asked for the box to be emptied (a `/clear` agreed to after the host asked what it
  // would reach).
  let asks = untracked(() => store.clearing());
  effect(() => {
    if (store.clearing() === asks) {
      return;
    }
    asks = store.clearing();
    untracked(() => {
      clearProgrammatically();
    });
  });

  // Central tabs keep their editors mounted. Only the visible one owns the composer stop.
  effect(() => {
    if (!options.active()) {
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

  // Choose the initial caret before mounting. A later refresh must not move it.
  const resume = untracked(() => !isBlankDoc(editor.doc()));
  const initialFocus =
    (untracked(options.autoFocus) || resume) && untracked(canFocus);
  if (initialFocus && untracked(options.autoFocus) && resume) {
    editor.session.run(focus("end"));
  }

  // Closing the last extra tab removes its focus target. Preserve roving focus
  // while any tabs remain and never summon the phone keyboard on return.
  let hadTabs = untracked(() => Boolean(options.hasTaskTabs?.()));
  effect(() => {
    const open = Boolean(options.hasTaskTabs?.());
    const returning = hadTabs && !open;
    hadTabs = open;
    if (!returning) {
      return;
    }
    const restore = (): void => {
      if (
        options.hasTaskTabs?.() !== true &&
        options.autoFocus() &&
        canFocus() &&
        !overlayShowing()
      ) {
        editor.focus();
      }
    };
    if (platform.os === "web") {
      const timer = setTimeout(restore, 0);
      cleanup((): void => {
        clearTimeout(timer);
      });
      return;
    }
    queueMicrotask(restore);
  });

  return {
    editor,
    suggestion,
    files$,
    limits,
    out,
    quotes,
    draftPlugin,
    typingGuard,
    initialFocus,
    runProgrammaticEdit,
    clearProgrammatically,
    setDocProgrammatically,
  };
}

/** Floating composer containing the rich editor and its single-row action bar. */
export function ComposerEditorCard(props: {
  editor: EditorHandle;
  suggestion?: string | undefined;
  name: string;
  editable: boolean;
  offline: boolean;
  initialFocus: boolean;
  onCardWidth?: (width: number) => void;
  actions: JSX.Element;
}): JSX.Element {
  const c = colors();
  const hintHeight = signal<number>();
  const surface = computed(() =>
    floatingGlass(c(), c().input, props.editor.focused() ? "typing" : "bar"),
  );
  return (
    <View
      accessibilityState={{ disabled: props.offline }}
      onLayout={(event) => props.onCardWidth?.(event.bounds.size.width)}
      style={{
        position: "relative",
        borderRadius: radius.xl,
        borderWidth: border.hair,
        borderColor: c().border,
        boxShadow: shadow().card,
        ...surface(),
        // Reserve the border space on glass to keep editor and action geometry stable.
        padding: surface().borderWidth === 0 ? border.hair : 0,
        ...(props.editor.focused() ? focusRing(c(), "inset") : {}),
        opacity: props.offline ? opacity.disabled : 1,
        pointerEvents: props.offline ? "none" : undefined,
      }}
    >
      <View
        style={{
          flexDirection: "column",
          alignItems: "stretch",
        }}
      >
        <chatText.Editor
          editor={props.editor}
          label={uiText("message")}
          placeholder={
            props.suggestion !== undefined && props.suggestion !== ""
              ? ""
              : uiText("messageWithCount", { name: props.name })
          }
          minHeight={
            props.suggestion !== undefined && props.suggestion !== ""
              ? hintHeight()
              : undefined
          }
          editable={props.editable}
          autoFocus={props.initialFocus}
          maxHeight={
            // Of the screen above the keyboard while it is up.
            (windowSize().height - keyboardFrame().height) * 0.4
          }
          padding={{
            ...editorPad,
            right: space[12],
          }}
        />
        <If when={props.suggestion}>
          {(text) => (
            <ReplySuggestion text={text()} onHeight={hintHeight.set} />
          )}
        </If>
        {props.actions}
      </View>
    </View>
  );
}
