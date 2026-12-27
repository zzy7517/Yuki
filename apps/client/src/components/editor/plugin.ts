import type {
  DocNode,
  ClipboardAction,
} from "@yuki/client-contracts/composer-doc";

import type { Stand } from "@yuki/client-contracts/composer-markdown";
import type { JSX } from "nsh";
import type {
  RichEditorSession,
  RichEditorFile,
  MarkdownExtension,
  RichEditorPlugin,
  RichExtension,
  RichExtensionClass,
  RichPluginSpec,
  TextViewCodeAction,
  TextViewCustomNode,
  TextViewDocument,
} from "nsh/base";

import type { TextParts, TextStyles, TextTheme } from "./look";
import type { ShownText } from "./view-source";

/** What a plugin adds to editing (nsh `RichEditor`). */
interface EditorPart {
  /** Formatted text (Markdown as you type): pastes of Markdown and of code are read as such. */
  rich?: boolean;
  /** What it draws in the text's own layer (a code block's header), scrolling with it. */
  contentLayer?: (editor: EditorHandle) => JSX.Element;
  /** Extensions: node types (with their views), keys and kernel plugins, by priority; made per
   * editor when they depend on it (`rich`: keys for nodes only formatted text has). */
  extensions?:
    | (RichExtension | RichExtensionClass)[]
    | ((editor: { rich: boolean }) => (RichExtension | RichExtensionClass)[]);
  /** Kernel plugins after the extensions'. */
  plugins?: (RichPluginSpec | RichEditorPlugin)[];
  /** Takes a paste the clipboard rules sorted, returning whether it did. */
  paste?: (action: ClipboardAction, editor: EditorHandle) => boolean;
  /** Takes files (pasted, dropped, picked): whether it did. */
  files?: (files: File[], editor: EditorHandle) => boolean;
  /** Runs once the editor exists; what it returns runs when the editor goes. */
  setup?: (editor: EditorHandle) => void | (() => void);
  /** What it draws over the editor (a suggestion list), placed by the editor's box. */
  overlay?: () => JSX.Element;
  /** What it draws above the text, inside the box (a notice). */
  header?: () => JSX.Element;
}

/** What a view's drawings get: the theme, and the look of the text they are in. */
export interface ViewContext {
  theme: TextTheme;
  parts: TextParts;
  /** The text's size. */
  variant: "body" | "small";
  /** Whether the shown text is still being streamed. */
  streaming?: boolean;
}

/** What a plugin adds where the text is shown (nsh `TextView`). */
export interface ViewPart {
  /** Its syntax in the Markdown, read as custom nodes (a mention's stand-in: `standIn`). */
  extensions?: MarkdownExtension[];
  /** Draws its custom nodes, by name. */
  renderCustom?: Record<
    string,
    (node: TextViewCustomNode, view: ViewContext) => JSX.Element
  >;
  /** The buttons over each code block (`copy` is the view's own). */
  codeBlockActions?: TextViewCodeAction[];
  /** What it adds to one shown text: made with the view (contexts are read here), so it can keep
   * state of that text's own (a paste opened, the picture looked at). */
  shown?: (view: ViewContext) => ShownPart;
}

/** A plugin's part in one shown text (`ViewPart.shown`). */
export interface ShownPart {
  /** Handle link presses here instead of asking the system to open every URL. */
  onLinkPress?: (url: string) => void;
  /** Whether `document` and `after` have anything to do in this text (its Markdown and what its
   * blocks stand for); when no part has, the view reads the Markdown itself, which is fastest.
   * Without it, they always have. */
  touches?: (source: { markdown: string; stands: readonly Stand[] }) => boolean;
  /** The text before it is read (an opened paste is its text again). */
  source?: (text: ShownText) => ShownText;
  /** The document as read, before it is shown (pictures as chips, or taken out to go under it). */
  document?: (
    document: TextViewDocument,
    source?: { markdown: string; stands: readonly Stand[] },
  ) => TextViewDocument;
  /** Draws its custom nodes in this text, by name (over the plugin's `renderCustom`). */
  renderCustom?: Record<string, (node: TextViewCustomNode) => JSX.Element>;
  /** Drawn under the text (cards, a viewer), made once: `document` is the document as read (empty
   * while no part `touches` the text). */
  after?: (document: () => TextViewDocument) => JSX.Element;
}

/**
 * A text plugin: what it adds to writing a text (`editor`), to showing it (`view`), and the look of
 * both (`styles`: the parts both draw alike, and each side's own). A plugin only for writing (the
 * send keys, the draft store, the length limit) has only `editor`.
 */
export interface TextPlugin {
  name: string;
  editor?: EditorPart;
  view?: ViewPart;
  styles?: TextStyles;
}

/** The editor the composer, description field and popover hold: the session and its signals. */
export interface EditorHandle {
  session: RichEditorSession;
  /** Moves with every change of the document. */
  revision: () => number;
  /** An input method is composing (its text is not in the document yet). */
  composing: () => boolean;
  focused: () => boolean;
  /** The editor box's width, for overlays that must stay inside it. */
  width: () => number;
  /** Moves each time the text is laid out again (blocks' boxes, `nodeRect`, are new). */
  laidOut: () => number;
  has: (name: string) => boolean;
  /** Formatted text (a `rich` plugin is on). */
  rich: boolean;
  /** Sends files where a plugin takes them (the attachment plugin); false where none does. */
  addFiles: (files: File[]) => boolean;
  /** The document, as JSON. */
  doc: () => DocNode;
  /** Empties the document (after sending: one undoable change). */
  clear: () => void;
  /** Puts `doc` in place of the document. */
  setDoc: (doc: DocNode) => void;
  /** Puts blocks in where the caret is (`at` omitted) or at a position (0: before everything). */
  insert: (blocks: DocNode[], at?: number) => void;
  /** Calls `listener` on each change of the document; returns what stops it. */
  onChange: (listener: () => void) => () => void;
  focus: () => void;
  /** Called by `Editor`. */
  view: {
    composing: (value: boolean) => void;
    focused: (value: boolean) => void;
    width: (value: number) => void;
    laidOut: () => void;
    pasteFiles: (files: RichEditorFile[], uris: string[]) => void;
    dropFiles: (uris: string[]) => void;
  };
  plugins: TextPlugin[];
}
