import type { WorkspaceTarget } from "@yuki/client-contracts";
import { DOC_NODES, textToNodes } from "@yuki/client-contracts/composer-doc";
import { cleanup, signal } from "nsh";
import { chain, focus, insertContentAt, scrollIntoView } from "nsh/base";
import type { EditorHandle } from "../../components/editor/editor";
import { nodeSize } from "../../components/editor/positions";
import { oneStep } from "../../components/editor/step";
import type { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";

type Host = ReturnType<typeof useHost>;
type Writer = {
  origin: string;
  conversationId: string;
  writable: () => boolean;
  append: (text: string) => boolean;
};

export type WorkspaceReviewDraft = ReturnType<typeof createReviewDraft>;

/** One workspace and its own main composer, even when the same chat is open elsewhere. */
export function createReviewDraft(
  host: Host,
  reveal: () => void,
  conversationFor: (target: WorkspaceTarget) => string | null | undefined = (
    target,
  ) => target.conversationId,
) {
  const current = signal<Writer>();
  function bind(writer: Writer) {
    current.set(writer);
    cleanup(() => current.update((one) => (one === writer ? undefined : one)));
  }

  function forTarget(target: WorkspaceTarget) {
    const writer = current();
    if (!writer) return;
    // A global Leader can browse a directory bound to another conversation.
    const available = () =>
      writer === current() &&
      writer.conversationId === conversationFor(target) &&
      writer.origin === hostIdentity(host.address()) &&
      host.status() === "open" &&
      host.can("conversations.send") &&
      writer.writable();
    if (!available()) return;
    return (text: string) => {
      if (!text.trim() || !available() || !writer.append(text)) return false;
      reveal();
      return true;
    };
  }
  return { bind, forTarget };
}

/** Insert literal text in one undo step, preserving selected text, mentions and files. */
export function appendReviewPrompt(editor: EditorHandle, text: string) {
  const blocks = editor.doc().content ?? [];
  const end = blocks.reduce((size, node) => size + nodeSize(node), 0);
  const empty =
    blocks.length === 1 &&
    blocks[0]?.type === DOC_NODES.paragraph &&
    !blocks[0].content?.length;
  const inserted = editor.session.run(
    oneStep(
      chain([
        insertContentAt(
          { from: empty ? 0 : end, to: end },
          textToNodes(empty ? text : `\n${text}`),
        ),
        focus("end"),
        scrollIntoView(),
      ]),
    ),
  );
  if (inserted) editor.focus();
  return inserted;
}
