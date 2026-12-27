import type { EditorHandle } from "../../components/editor/plugin";
import type { WorkspaceTarget } from "@yuki/client-contracts";
import { DOC_NODES, textToNodes } from "@yuki/client-contracts/composer-doc";
import { cleanup, signal } from "nsh";
import { chain, focus, insertContentAt, scrollIntoView } from "nsh/base";

import { nodeSize } from "../../components/editor/positions";
import { oneStep } from "../../components/editor/step";
import type { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";

type Host = ReturnType<typeof useHost>;
interface Writer {
  origin: string;
  conversationId: string;
  writable: () => boolean;
  append: (text: string) => boolean;
}

export interface WorkspaceReviewDraft {
  bind(writer: Writer): void;
  forTarget(target: WorkspaceTarget): Writer["append"] | undefined;
}

/** One workspace and its own main composer, even when the same chat is open elsewhere. */
export function createReviewDraft(
  host: Host,
  reveal: () => void,
  conversationFor: (target: WorkspaceTarget) => string | null | undefined = (
    target,
  ): string | undefined => target.conversationId,
): WorkspaceReviewDraft {
  const current = signal<Writer>();
  function bind(writer: Writer): void {
    current.set(writer);
    cleanup(() => {
      current.update((one) => (one === writer ? undefined : one));
    });
  }

  function forTarget(target: WorkspaceTarget): Writer["append"] | undefined {
    const writer = current();
    if (!writer) {
      return undefined;
    }
    // A global Leader can browse a directory bound to another conversation.
    const available = (): boolean =>
      writer === current() &&
      writer.conversationId === conversationFor(target) &&
      writer.origin === hostIdentity(host.address()) &&
      host.status() === "open" &&
      host.can("conversations.send") &&
      writer.writable();
    if (!available()) {
      return undefined;
    }
    return (text: string): boolean => {
      if (!text.trim() || !available() || !writer.append(text)) {
        return false;
      }
      reveal();
      return true;
    };
  }
  return { bind, forTarget };
}

/** Insert literal text in one undo step, preserving selected text, mentions and files. */
export function appendReviewPrompt(
  editor: EditorHandle,
  text: string,
): boolean {
  const blocks = editor.doc().content ?? [];
  const end = blocks.reduce((size, node) => size + nodeSize(node), 0);
  const empty =
    blocks.length === 1 &&
    blocks[0]?.type === DOC_NODES.paragraph &&
    (blocks[0].content?.length ?? 0) === 0;
  const insert = insertContentAt(
    { from: empty ? 0 : end, to: end },
    textToNodes(empty ? text : `\n${text}`),
  );
  const command = chain([insert, focus("end"), scrollIntoView()]);
  const inserted = editor.session.run(oneStep(command));
  if (inserted) {
    editor.focus();
  }
  return inserted;
}
