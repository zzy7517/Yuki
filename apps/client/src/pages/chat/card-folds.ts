import { batch, signal, Storage, untracked, type Signal } from "nsh";
import { getLru, setLru } from "../../services/bounded-lru";
import { readStored } from "../../services/stored";

/**
 * Which transcript cards the reader opened or folded, kept by the row they were drawn from.
 *
 * A card's default is a folded line, a draft and a task card alike. Once the reader
 * opens or folds one themselves, that choice stands, by the row's id and through a reload, It is kept on this
 * device rather than on the host, because how much of a conversation was open is a habit of a
 * screen, not of the conversation.
 */
const key = "yuki.card-folds.v1";
/** Past a few hundred, the choices kept are ones no reader looks for again. */
const keep = 500;

type HydrationState = "idle" | "loading" | "ready" | "failed";

export interface CardFoldsStore {
  /** Whether the card drawn from row `id` is open: the reader's choice, else `defaultOpen`. */
  cardOpen: (id: string, defaultOpen: boolean) => boolean;
  /** Remember how the reader left the card drawn from row `id`. */
  setCardOpen: (id: string, open: boolean) => void;
}

export function createCardFolds(storageKey = key): CardFoldsStore {
  /** Persisted fold choices in LRU order (oldest first). */
  const persisted = new Map<string, 0 | 1>();
  /** Per-card fine-grained signals (bounded LRU) so toggling one card never wakes other rows. */
  const cardSignals = new Map<string, Signal<0 | 1 | undefined>>();
  let hydrationState: HydrationState = "idle";
  let dirty = false;
  let writeTail: Promise<void> = Promise.resolve();

  function signalFor(id: string): Signal<0 | 1 | undefined> {
    const existing = getLru(cardSignals, id);
    if (existing !== undefined) {
      return existing;
    }
    const created = signal<0 | 1 | undefined>(persisted.get(id));
    setLru(cardSignals, id, created, keep);
    return created;
  }

  async function persistAfter(previous: Promise<void>): Promise<void> {
    await previous;
    if (hydrationState !== "ready" || !dirty) {
      return;
    }
    dirty = false;
    const serialized = JSON.stringify(Object.fromEntries(persisted));
    try {
      await Storage.setItem(storageKey, serialized);
    } catch {
      // Ignore storage write failure; in-memory choices remain intact.
    }
  }

  function flush(): void {
    if (hydrationState !== "ready" || !dirty) {
      return;
    }
    writeTail = persistAfter(writeTail);
  }

  async function hydrateFromStorage(): Promise<void> {
    try {
      const raw = await readStored(storageKey);
      if (raw === null || raw === "") {
        hydrationState = "ready";
        if (dirty) {
          flush();
        }
        return;
      }
      const read: unknown = JSON.parse(raw);
      if (typeof read !== "object" || read === null || Array.isArray(read)) {
        hydrationState = "failed";
        return;
      }
      const merged = new Map<string, 0 | 1>();
      for (const [id, choice] of Object.entries(read)) {
        const value: unknown = choice;
        if (value === 0 || value === 1) {
          merged.set(id, value);
        }
      }
      // A choice made before storage answered is newer than what it held.
      for (const [id, choice] of persisted) {
        merged.delete(id);
        merged.set(id, choice);
      }
      while (merged.size > keep) {
        const oldest = merged.keys().next();
        if (oldest.done === true) {
          break;
        }
        merged.delete(oldest.value);
      }
      batch(() => {
        persisted.clear();
        for (const [id, choice] of merged) {
          persisted.set(id, choice);
          const sig = cardSignals.get(id);
          if (sig !== undefined && untracked(sig) !== choice) {
            sig.set(choice);
          }
        }
      });
      hydrationState = "ready";
      if (dirty) {
        flush();
      }
    } catch {
      hydrationState = "failed";
    }
  }

  function load(): void {
    if (hydrationState !== "idle") {
      return;
    }
    hydrationState = "loading";
    void hydrateFromStorage();
  }

  return {
    cardOpen(id: string, defaultOpen: boolean): boolean {
      load();
      const choice = signalFor(id)();
      return choice === undefined ? defaultOpen : choice === 1;
    },

    setCardOpen(id: string, open: boolean): void {
      load();
      const value: 0 | 1 = open ? 1 : 0;
      batch(() => {
        setLru(persisted, id, value, keep, (_evicted, evictedId) => {
          if (evictedId === id) {
            return;
          }
          const stale = cardSignals.get(evictedId);
          if (stale !== undefined && untracked(stale) !== undefined) {
            stale.set(undefined);
          }
        });
        signalFor(id).set(value);
      });
      dirty = true;
      flush();
    },
  };
}

const defaultStore = createCardFolds();

/** Whether the card drawn from row `id` is open: the reader's choice, else `defaultOpen`. */
export function cardOpen(id: string, defaultOpen: boolean): boolean {
  return defaultStore.cardOpen(id, defaultOpen);
}

/** Remember how the reader left the card drawn from row `id`. */
export function setCardOpen(id: string, open: boolean): void {
  defaultStore.setCardOpen(id, open);
}
