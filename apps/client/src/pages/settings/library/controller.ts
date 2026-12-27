import { cleanup, computed, context, effect, signal, untracked } from "nsh";
import { showToast } from "../../../components/toast";
import { createRovingFocus } from "../../../ui/behaviors";

// Standalone and legacy libraries use the main service directly.
export const LibraryOnline = context<() => boolean>(() => true);

/** Browser launches and toasts outlive a page. Only its mounted owner may emit them. */
export function useLibraryEffects() {
  const online = LibraryOnline();
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });
  const current = (): boolean => mounted && online();
  const notify = (note: Parameters<typeof showToast>[0]): void => {
    if (current()) {
      showToast(note);
    }
  };
  return { current, notify, online };
}

/** Default initial row budget for long MCP & Skills lists (aligned with Magpie's progressive fold). */
export const LIST_INITIAL_VISIBLE = 15;
/** Fold only when at least 3 rows would remain hidden ("two or fewer aren't worth a click"). */
export const LIST_FOLD_THRESHOLD = LIST_INITIAL_VISIBLE + 2;
/** How many additional rows each "Show more" press reveals on very long lists. */
export const LIST_EXPAND_STEP = 30;

/**
 * Progressive list reveal for long MCP & Skills lists.
 * Keeps initial render light by displaying the first `LIST_INITIAL_VISIBLE` items with a
 * "Show N more" footer, while bypassing the fold whenever searching/filtering and automatically
 * revealing any active selection beyond the fold.
 */
export function createListFold<TItem extends { id: string }>(options: {
  shown: () => readonly TItem[];
  bypass: () => boolean;
  selectedId: () => string | undefined;
}) {
  const limit = signal(LIST_INITIAL_VISIBLE);

  effect(() => {
    const total = options.shown().length;
    if (
      total <= LIST_FOLD_THRESHOLD &&
      untracked(() => limit()) !== LIST_INITIAL_VISIBLE
    ) {
      untracked(() => {
        limit.set(LIST_INITIAL_VISIBLE);
      });
    }
  });

  // Bump the visible limit only when `selectedId` changes to a new item past the current fold,
  // so calling `showLess()` cleanly collapses back even when a later item is already selected.
  // Only mark `lastRevealedId` once the item is actually located while not bypassing, so async
  // `onSaved` selections or selections made while searching still reveal once the list settles.
  let lastRevealedId: string | undefined;
  effect(() => {
    const current = options.selectedId();
    if (current === undefined) {
      lastRevealedId = undefined;
      return;
    }
    if (current === lastRevealedId) {
      return;
    }
    if (options.bypass()) {
      return;
    }
    const list = options.shown();
    if (list.length <= LIST_FOLD_THRESHOLD) {
      lastRevealedId = current;
      return;
    }
    const idx = list.findIndex((one) => one.id === current);
    if (idx === -1) {
      return;
    }
    lastRevealedId = current;
    const curLimit = untracked(() => limit());
    if (idx >= curLimit) {
      untracked(() => {
        limit.set(idx + 1);
      });
    }
  });

  const visible = computed<readonly TItem[]>(() => {
    const list = options.shown();
    if (options.bypass() || list.length <= LIST_FOLD_THRESHOLD) {
      return list;
    }
    const cap = limit();
    return cap >= list.length ? list : list.slice(0, cap);
  });

  const remaining = computed(() =>
    Math.max(0, options.shown().length - visible().length),
  );

  const canCollapse = computed(
    () =>
      !options.bypass() &&
      options.shown().length > LIST_FOLD_THRESHOLD &&
      remaining() === 0,
  );

  const showMore = (): void => {
    const total = options.shown().length;
    const next = visible().length + LIST_EXPAND_STEP;
    limit.set(total - next <= 10 ? total : next);
  };

  const showLess = (): void => {
    limit.set(LIST_INITIAL_VISIBLE);
  };

  return {
    visible,
    remaining,
    canCollapse,
    showMore,
    showLess,
  };
}

/** Compare two string sets regardless of element order. */
export function sameStringSet(
  a: readonly string[],
  b: readonly string[],
): boolean {
  return a.length === b.length && a.every((id) => b.includes(id));
}

/**
 * Monotonic request generation guard for async library reads (`skills.read`,
 * `skills.readFile`). Discards out-of-order responses and any responses
 * resolving after component cleanup.
 */
export function createLatestRequest() {
  let seq = 0;
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  return {
    next: () => ++seq,
    isLatest: (token: number) => alive && token === seq,
    cancel: () => {
      seq += 1;
    },
  };
}

/**
 * Optimistic per-item pending state map that automatically clears an item's
 * pending entry once the host list catches up (or removes the item).
 */
export function createPendingReconciler<TItem extends { id: string }, TPending>(
  items: () => readonly TItem[],
  matches: (item: TItem, pending: TPending) => boolean,
) {
  const pendingById = signal<Record<string, TPending>>({});

  effect(() => {
    const map = pendingById();
    const keys = Object.keys(map);
    if (keys.length === 0) {
      return;
    }
    const byId = new Map(items().map((one) => [one.id, one]));
    let changed = false;
    const next: Record<string, TPending> = {};
    for (const [id, wait] of Object.entries(map)) {
      const now = byId.get(id);
      if (now === undefined || matches(now, wait)) {
        changed = true;
      } else {
        next[id] = wait;
      }
    }
    if (changed) {
      untracked(() => {
        pendingById.set(next);
      });
    }
  });

  return {
    get: (id: string): TPending | undefined => pendingById()[id],
    set: (id: string, next: TPending | undefined): void => {
      const copy = { ...pendingById() };
      if (next === undefined) {
        delete copy[id];
      } else {
        copy[id] = next;
      }
      pendingById.set(copy);
    },
  };
}

/**
 * Master-detail selection, neighbor fallback on removal, mobile detail drawer,
 * Discover mode toggle, and vertical roving focus shared by MCP & Skills libraries.
 */
export function createLibrarySelection<TItem extends { id: string }>(options: {
  all: () => readonly TItem[];
  shown: () => readonly TItem[];
  split: () => boolean;
  foldBypass?: () => boolean;
}) {
  const selectedId = signal<string | undefined>();
  const detailMode = signal<"item" | "discover">("item");
  const mobileDetailOpen = signal(false);

  const fold = createListFold({
    shown: options.shown,
    bypass: options.foldBypass ?? ((): true => true),
    selectedId,
  });

  let previousShownIds: string[] = [];
  effect(() => {
    const list = options.shown();
    const all = options.all();
    const current = selectedId();
    if (current !== undefined && !all.some((one) => one.id === current)) {
      const oldIndex = previousShownIds.indexOf(current);
      const nextId =
        oldIndex >= 0 && list.length > 0
          ? list[Math.min(oldIndex, list.length - 1)]?.id
          : list[0]?.id;
      previousShownIds = list.map((one) => one.id);
      untracked(() => {
        selectedId.set(nextId);
        if (!options.split() && detailMode() === "item") {
          mobileDetailOpen.set(false);
        }
      });
      return;
    }
    previousShownIds = list.map((one) => one.id);
    if (options.split() && detailMode() === "item" && list.length > 0) {
      if (current === undefined || !list.some((one) => one.id === current)) {
        untracked(() => {
          selectedId.set(list[0]?.id);
        });
      }
    }
  });

  const activeItem = computed<TItem | undefined>(() => {
    const list = options.shown();
    const current = selectedId();
    if (current !== undefined) {
      const exact =
        list.find((one) => one.id === current) ??
        (!options.split()
          ? options.all().find((one) => one.id === current)
          : undefined);
      if (exact !== undefined) {
        return exact;
      }
    }
    return options.split() ? list[0] : undefined;
  });

  const selectItem = (id: string): void => {
    selectedId.set(id);
    detailMode.set("item");
    if (!options.split()) {
      mobileDetailOpen.set(true);
    }
  };

  const openDiscover = (): void => {
    detailMode.set("discover");
    if (!options.split()) {
      mobileDetailOpen.set(true);
    }
  };

  const closeMobileDetail = (): void => {
    mobileDetailOpen.set(false);
    if (detailMode() === "discover") {
      detailMode.set("item");
    }
  };

  const handleRemoved = (removedId: string): void => {
    const list = options.shown();
    const index = list.findIndex((entry) => entry.id === removedId);
    const neighbor = list[index + 1]?.id ?? list[index - 1]?.id ?? undefined;
    if (selectedId() === removedId) {
      selectedId.set(neighbor);
      if (!options.split()) {
        mobileDetailOpen.set(false);
      }
    }
  };

  const roving = createRovingFocus({
    orientation: "vertical",
    activeId: () => {
      const visible = fold.visible();
      const active = activeItem()?.id;
      if (active !== undefined && visible.some((one) => one.id === active)) {
        return active;
      }
      return visible[0]?.id;
    },
    items: () => fold.visible().map((one) => ({ id: one.id })),
    onFocusChange: (id) => {
      selectedId.set(id);
      if (options.split()) {
        detailMode.set("item");
      }
    },
  });

  return {
    selectedId,
    detailMode,
    mobileDetailOpen,
    activeItem,
    selectItem,
    openDiscover,
    closeMobileDetail,
    handleRemoved,
    fold,
    roving,
  };
}
