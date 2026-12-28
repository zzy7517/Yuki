import type {
  DocNode,
  SerializedDraft,
} from "@yuki/client-contracts/composer-doc";
import { type JSX, type ViewStyle, computed, Text, untracked, View } from "nsh";
import {
  type TextViewDocument,
  type TextViewSelectionEvent,
  type TextViewStyles,
  TextView,
} from "nsh/base";
import { createEditor as makeEditor, Editor as EditorView } from "./editor";
import {
  type TextTheme,
  baseText,
  partsOf,
  useTextTheme,
  viewLook,
} from "./look";
import {
  type StoredText,
  docToStoredMarkdown,
  markdownToDoc,
} from "./markdown";
import type { TextPlugin, ViewContext, ViewPart, EditorHandle } from "./plugin";
import {
  type ShownText,
  neededExtensions,
  readsDirectly,
  standNode,
  viewDocument,
  viewSource,
} from "./view-source";

import { selectedText } from "./selected-text";
import { selectShown, takeShownCopies } from "../../ui/shown-selection";

const EMPTY: TextViewDocument = { blocks: [] };

export type { TextPlugin } from "./plugin";

/** What the view of a text takes. */
interface TextViewProps {
  /** The text as kept (Markdown, with its pastes and mentions), and the files sent with it. */
  text: ShownText;
  /** The place's own plugins (mentions, files), as `createEditor` takes them. */
  plugins?: TextPlugin[];
  label?: string;
  variant?: "body" | "small";
  /** The text is still being written (an agent's reply): what its end leaves open is shown
   * closed, and only the block being written is drawn again. */
  streaming?: boolean;
  /** Its text can be selected and copied (default true). */
  selectable?: boolean;
  /** The selection changed (to quote a part of it). */
  onSelectionChange?: (event: TextSelection) => void;
  style?: ViewStyle;
}

/** A selection in a shown text. */
export interface TextSelection extends TextViewSelectionEvent {
  /** The selected text as the text reads: a mention is `@Ada` (a platform's selection leaves
   * such blocks out), lines are the text's own (not where it wrapped), no list markers. */
  read: () => string;
}

/** What a place's text is made with: its plugins, and Markdown in and out. */
export interface TextSystem {
  plugins: readonly TextPlugin[];
  /** An editor with the system's plugins and the place's own (a draft store, the send keys). */
  createEditor: (options?: {
    plugins?: TextPlugin[];
    /** The first document: a saved draft. */
    doc?: DocNode | null;
    /** Or the first text, as kept (Markdown, with its pastes and mentions). */
    text?: StoredText;
  }) => EditorHandle;
  /** The editor's view. */
  Editor: typeof EditorView;
  /** Text as kept, shown (nsh `TextView`) with the view half of the system's plugins. */
  View: (props: TextViewProps) => JSX.Element;
  /** Markdown (with its pastes and mentions) as a document. */
  read: (text: StoredText) => DocNode;
  /** A document as Markdown to keep or send. */
  write: (doc: DocNode) => SerializedDraft;
}

/** The view half of `plugins`: their syntax, their drawings by node name, the code blocks'. */
function viewOf(plugins: TextPlugin[]) {
  const extensions = plugins.flatMap((plugin) => plugin.view?.extensions ?? []);
  const renderers: NonNullable<ViewPart["renderCustom"]> = {};
  for (const plugin of plugins) {
    Object.assign(renderers, plugin.view?.renderCustom);
  }
  const actions = plugins.find((plugin) => plugin.view?.codeBlockActions)?.view;
  return {
    plugins,
    extensions,
    renderers,
    codeBlockActions: actions?.codeBlockActions,
  };
}

/** The view's styles for a theme, made once per theme, style-bearing plugin instances and size:
 * a transcript shows many texts, while two systems with styled plugins of the same name stay
 * distinct and view-only plugins without styles share the same cached look. */
const looks = new WeakMap<object, Map<string, TextViewStyles>>();
const pluginIds = new WeakMap<TextPlugin, number>();
let nextPluginId = 1;
function idOfPlugin(plugin: TextPlugin): number {
  let id = pluginIds.get(plugin);
  if (id === undefined) {
    id = nextPluginId++;
    pluginIds.set(plugin, id);
  }
  return id;
}

/** Number of cached `TextViewStyles` entries for a theme palette (for tests). */
export function lookCacheSize(themeColors: object): number {
  return looks.get(themeColors)?.size ?? 0;
}

function styles(
  plugins: readonly TextPlugin[],
  theme: TextTheme,
  variant: "body" | "small",
): TextViewStyles {
  let byTheme = looks.get(theme.colors);
  if (!byTheme) {
    byTheme = new Map();
    looks.set(theme.colors, byTheme);
  }
  const key = [
    theme.font,
    theme.mono,
    variant,
    ...plugins
      .filter((plugin) => plugin.styles)
      .map((plugin) => `${plugin.name}#${idOfPlugin(plugin)}`),
  ].join("|");
  let look = byTheme.get(key);
  if (!look) {
    const parts = viewLook(plugins, theme);
    const reading = variant === "body";
    look = {
      ...parts,
      // Block gaps leave soft line breaks and the first and last lines untouched.
      root: {
        ...baseText(theme, variant, reading ? "prose" : "ui"),
        gap: reading ? theme.tokens.space[12] : 0,
      },
      paragraph: { marginTop: 0, marginBottom: 0 },
      ...(reading && parts.strong
        ? { strong: { ...parts.strong, color: theme.colors.ink } }
        : {}),
      list: { ...parts.list, gap: reading ? theme.tokens.space[8] : 0 },
    };
    byTheme.set(key, look);
  }
  return look;
}

/** Reads `text` against the rendered document (`rendered` when plugins transformed it, else
 * `fallback`), so stripped nodes (such as pictures moved below the text) never leak back in and
 * unfolded paste blocks match partial selections. */
export function readSelectionFrom(
  text: string,
  direct: boolean,
  rendered: TextViewDocument | undefined,
  fallback: () => TextViewDocument,
): string {
  const whole = direct ? fallback() : (rendered ?? fallback());
  return selectedText(text, whole) ?? text;
}

/**
 * The text system: one set of plugins for writing a text (nsh `RichEditor`) and for showing it
 * (nsh `TextView`), each plugin saying both halves and their look. Markdown is what is kept
 * (`write`, read back with `read`); the editor's document lives only while it is edited. Places
 * use only this: neither editor's nor view's API.
 */
export function createTextSystem(plugins: TextPlugin[]): TextSystem {
  const names = new Set<string>();
  for (const plugin of plugins) {
    if (names.has(plugin.name)) {
      throw new Error(`text plugin ${plugin.name} is given twice`);
    }
    names.add(plugin.name);
  }
  const read = (text: StoredText) => markdownToDoc(text);
  const createEditor: TextSystem["createEditor"] = (options = {}) =>
    makeEditor({
      plugins: [...plugins, ...(options.plugins ?? [])],
      doc: options.doc ?? (options.text ? read(options.text) : undefined),
    });
  return {
    plugins,
    createEditor,
    Editor: EditorView,
    View(props) {
      const theme = useTextTheme();
      const own = viewOf([...plugins, ...(props.plugins ?? [])]);
      const { extensions } = own;
      // Read as it is used, so a drawing follows the theme.
      const context: ViewContext = {
        get theme() {
          return theme();
        },
        get parts() {
          return partsOf(own.plugins, theme());
        },
        get variant() {
          return props.variant ?? "body";
        },
        get streaming() {
          return props.streaming;
        },
      };
      // Each plugin's part in this text, made once, here (where contexts can be read).
      const shown = own.plugins.flatMap((plugin) => {
        const part = plugin.view?.shown?.(context);
        return part ? [part] : [];
      });
      const onLinkPress = shown.find((part) => part.onLinkPress)?.onLinkPress;
      const renderers = { ...own.renderers };
      for (const part of shown) {
        for (const [name, draw] of Object.entries(part.renderCustom ?? {})) {
          renderers[name] = (node): JSX.Element => draw(node);
        }
      }
      /** The text as the view reads it: its Markdown, and what its blocks stand for. */
      const source = computed(() => {
        let text = props.text;
        for (const part of shown) {
          if (part.source) {
            text = part.source(text);
          }
        }
        return viewSource(text);
      });
      /** Whether the view reads the Markdown itself (as it does fastest), its blocks taken back
       * as they are drawn: no plugin has anything to change in this text's document. */
      const direct = computed(() => {
        const current = source();
        return (
          readsDirectly(current.markdown, current.stands) &&
          shown.every((part) =>
            part.document || part.after
              ? part.touches?.(current) === false
              : true,
          )
        );
      });
      /** The document as read: its blocks with their attributes, before plugins arrange it. */
      const read = computed(() => {
        if (direct()) {
          return EMPTY;
        }
        const { markdown, stands } = source();
        return viewDocument(
          TextView.parse(
            markdown,
            {
              html: false,
              preserveLineBreaks: true,
              streaming: props.streaming,
            },
            extensions,
          ),
          stands,
        );
      });
      const document = computed(() => {
        if (direct()) {
          return;
        }
        let doc = read();
        const current = source();
        for (const part of shown) {
          if (part.document) doc = part.document(doc, current);
        }
        return doc;
      });
      function readSelection(text: string): string {
        const { markdown, stands } = source();
        return readSelectionFrom(text, direct(), document(), () =>
          direct()
            ? viewDocument(
                TextView.parse(
                  markdown,
                  { html: false, preserveLineBreaks: true },
                  extensions,
                ),
                stands,
              )
            : read(),
        );
      }
      // This text's selection, for an editor that keeps the focus meanwhile (./shown-selection).
      const self = {};
      takeShownCopies(self);
      return (
        <View
          accessibilityLabel={props.label}
          testID="text"
          style={props.style}
        >
          <TextView
            markdown={direct() ? source().markdown : undefined}
            document={document()}
            extensions={
              direct()
                ? neededExtensions(extensions, source().stands)
                : undefined
            }
            options={{
              html: false,
              preserveLineBreaks: true,
              streaming: props.streaming,
            }}
            selectable={props.selectable ?? true}
            onSelectionChange={(event) => {
              const readValue = (): string =>
                untracked(() => readSelection(event.text));
              selectShown(self, event.text, readValue);
              props.onSelectionChange?.({ ...event, read: readValue });
            }}
            links={onLinkPress ? "report" : "open"}
            onLinkPress={({ url }) => onLinkPress?.(url)}
            styles={styles(own.plugins, theme(), props.variant ?? "body")}
            renderCustom={(read) => {
              const node = direct()
                ? standNode(read, untracked(source).stands)
                : read;
              return (
                renderers[node.name]?.(node, context) ?? (
                  <Text>{node.text ?? ""}</Text>
                )
              );
            }}
            codeBlockActions={own.codeBlockActions ?? [{ id: "copy" }]}
          />
          {shown.flatMap((part) => (part.after ? [part.after(read)] : []))}
        </View>
      );
    },
    read,
    write: docToStoredMarkdown,
  };
}
