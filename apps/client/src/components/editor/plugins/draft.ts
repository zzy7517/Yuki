import type { DocNode } from "@yuki/client-contracts/composer-doc";

import type { TextPlugin, EditorHandle } from "../plugin";

/**
 * Keeps the document where the place keeps its draft (each chat, each task, each popover its
 * own), on every change: the draft comes back after switching away, closing the app or a crash.
 * The place opens the editor with the saved document (`createEditor({ doc })`), so a restored
 * draft is not an undo step. Reading the old composer's drafts once is the store's job
 * (`legacyDraftToDoc`).
 */
export function draft(store: {
  save: (doc: DocNode) => void;
  flush?: () => void;
}): TextPlugin & { flush: (force?: boolean) => void } {
  let handle: EditorHandle | undefined;
  let queued = false;
  function flush(force = false): void {
    if (handle && (queued || force)) {
      queued = false;
      store.save(handle.doc());
    }
    store.flush?.();
  }
  return {
    name: "draft",
    flush,
    editor: {
      setup(editor) {
        handle = editor;
        const offRevision = editor.session.on("revision", () => {
          if (queued) {
            return;
          }
          queued = true;
          // A burst of changes (a paste, fast typing) is saved once.
          queueMicrotask(() => {
            if (!queued) {
              return;
            }
            queued = false;
            store.save(editor.doc());
          });
        });
        const offBlur = editor.session.on("blur", () => {
          flush();
        });
        return () => {
          offRevision();
          offBlur();
          flush();
          handle = undefined;
        };
      },
    },
  };
}
