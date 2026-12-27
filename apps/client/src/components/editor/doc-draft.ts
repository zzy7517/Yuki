import { type DocNode, isBlankDoc } from "@yuki/client-contracts/composer-doc";

import { signal, Storage } from "nsh";
import { readStored } from "../../services/stored";

const opened = new Map<string, ReturnType<typeof createDocDraft>>();

function createDocDraft(key: string) {
  const ready = signal(false);
  let doc: DocNode | null = null;
  let writes = Promise.resolve();
  void readStored(key)
    .then((raw) => {
      if (raw !== null && raw !== "") {
        doc = JSON.parse(raw) as DocNode;
      }
    })
    .catch(() => {})
    .finally(() => {
      ready.set(true);
    });
  return {
    ready,
    doc: () => doc,
    save(next: DocNode): void {
      doc = next;
      writes = writes
        .then(() =>
          isBlankDoc(next)
            ? Storage.removeItem(key)
            : Storage.setItem(key, JSON.stringify(next)),
        )
        .catch(() => {});
    },
  };
}

/**
 * A draft that is only a document (the insert popover's words), kept in `Storage` under
 * `key` so it outlives the view and the app. The chat's composer has its own store, which also
 * holds its uploads and outbox.
 */
export function openDocDraft(key: string) {
  let draft = opened.get(key);
  if (!draft) {
    draft = createDocDraft(key);
    opened.set(key, draft);
  }
  return draft;
}
