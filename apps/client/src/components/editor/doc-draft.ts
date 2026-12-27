import {
  type DocNode,
  isBlankDoc,
  isComposerDocument,
} from "@yuki/client-contracts/composer-doc";
import { parseJson } from "@yuki/json";
import { signal, Storage, untracked } from "nsh";
import { readStored } from "../../services/stored";

interface DocDraft {
  ready: () => boolean;
  readFailed: () => boolean;
  failedWrite: () => boolean;
  doc: () => DocNode | null;
  save: (next: DocNode) => void;
  retryLoad: () => Promise<void>;
  retrySave: () => void;
  readonly loaded: Promise<void>;
  readonly flushed: Promise<void>;
}

const opened = new Map<string, DocDraft>();

function createDocDraft(key: string): DocDraft {
  const status = signal<"loading" | "failed" | "ready">("loading");
  const failedWrite = signal(false);
  let doc: DocNode | null = null;
  let writes = Promise.resolve();

  async function load(): Promise<void> {
    status.set("loading");
    try {
      const raw = await readStored(key);
      if (raw !== null) {
        const saved = parseJson(raw);
        if (!isComposerDocument(saved)) {
          status.set("failed");
          return;
        }
        doc = saved;
      }
      status.set("ready");
    } catch {
      status.set("failed");
    }
  }

  async function write(previous: Promise<void>, next: DocNode): Promise<void> {
    await previous;
    try {
      await (isBlankDoc(next)
        ? Storage.removeItem(key)
        : Storage.setItem(key, JSON.stringify(next)));
      failedWrite.set(false);
    } catch {
      failedWrite.set(true);
    }
  }

  function save(next: DocNode): void {
    // The editor can flush during teardown. Only a confirmed read authorizes replacement.
    if (untracked(status) !== "ready") {
      return;
    }
    doc = next;
    writes = write(writes, next);
  }

  return {
    ready: (): boolean => status() === "ready",
    readFailed: (): boolean => status() === "failed",
    failedWrite,
    doc: (): DocNode | null => doc,
    save,
    async retryLoad(): Promise<void> {
      if (untracked(status) === "failed") {
        await load();
      }
    },
    retrySave(): void {
      if (untracked(failedWrite) && doc !== null) {
        save(doc);
      }
    },
    loaded: load(),
    get flushed(): Promise<void> {
      return writes;
    },
  };
}

/**
 * A draft that is only a document (the insert popover's words), kept in `Storage` under
 * `key` so it outlives the view and the app. The chat's composer has its own store, which also
 * holds its uploads and outbox.
 */
export function openDocDraft(key: string): DocDraft {
  let draft = opened.get(key);
  if (!draft) {
    draft = createDocDraft(key);
    opened.set(key, draft);
  }
  return draft;
}
