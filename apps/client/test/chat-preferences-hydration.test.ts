import { Storage } from "nsh";
import { expect } from "nsh/test";
import { createBrowserProfiles } from "../src/pages/chat/browser-profiles";
import { createCardFolds } from "../src/pages/chat/card-folds";
import { test } from "./async-test";

const settle = async (): Promise<void> => {
  await Promise.resolve();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 20);
  });
};

const readJson = async (
  getter: (id: string) => Promise<string | null>,
  id: string,
): Promise<unknown> => {
  const raw = await getter(id);
  if (raw === null) {
    throw new Error(`Expected stored JSON for ${id}`);
  }
  return JSON.parse(raw);
};

test("V18: opening a card while stored fold preferences are still loading preserves older choices across reload", async () => {
  const key = "yuki.test.card-folds.v18";
  await Storage.setItem(key, JSON.stringify({ A: 1 }));

  const pendingReads: ((raw: string | null) => void)[] = [];
  const originalGetItem = Storage.getItem.bind(Storage);
  Storage.getItem = async (id: string) => {
    if (id === key) {
      return new Promise<string | null>((resolve) => {
        pendingReads.push(resolve);
      });
    }
    return originalGetItem(id);
  };

  try {
    const store = createCardFolds(key);
    // Render card B (triggers initial load) and open B before storage answers.
    expect(store.cardOpen("B", false)).toBe(false);
    store.setCardOpen("B", true);
    expect(store.cardOpen("B", false)).toBe(true);

    // Storage has NOT been overwritten with {"B":1} before the initial read resolves.
    expect(await readJson(originalGetItem, key)).toEqual({ A: 1 });

    // Resolve initial read with {"A":1}: both A and B must be present in memory and on disk.
    const resolveRead = pendingReads.shift();
    expect(resolveRead).toBeDefined();
    resolveRead?.(JSON.stringify({ A: 1 }));
    await settle();
    expect(store.cardOpen("A", false)).toBe(true);
    expect(store.cardOpen("B", false)).toBe(true);
    expect(await readJson(originalGetItem, key)).toEqual({ A: 1, B: 1 });

    // Reload from storage: both choices survive.
    Storage.getItem = originalGetItem;
    const reloaded = createCardFolds(key);
    reloaded.cardOpen("A", false);
    await settle();
    expect(reloaded.cardOpen("A", false)).toBe(true);
    expect(reloaded.cardOpen("B", false)).toBe(true);
  } finally {
    Storage.getItem = originalGetItem;
    await Storage.removeItem(key);
  }
});

test("V18: a storage read failure does not let a new toggle overwrite unknown stored fold preferences", async () => {
  const key = "yuki.test.card-folds.read-failure";
  await Storage.setItem(key, JSON.stringify({ A: 1 }));

  const originalGetItem = Storage.getItem.bind(Storage);
  Storage.getItem = async (id: string) => {
    if (id === key) {
      throw new Error("disk unavailable");
    }
    return originalGetItem(id);
  };

  try {
    const store = createCardFolds(key);
    store.setCardOpen("B", true);
    expect(store.cardOpen("B", false)).toBe(true);
    await settle();
    // Disk still retains {"A":1} instead of being clobbered with {"B":1}.
    expect(await readJson(originalGetItem, key)).toEqual({ A: 1 });
  } finally {
    Storage.getItem = originalGetItem;
    await Storage.removeItem(key);
  }
});

test("V19: remembering a browser profile before or during hydration preserves existing saved profiles across reload", async () => {
  const key = "yuki.test.browser-profiles.v19";
  await Storage.setItem(key, JSON.stringify(["Work"]));

  const pendingReads: ((raw: string | null) => void)[] = [];
  const originalGetItem = Storage.getItem.bind(Storage);
  Storage.getItem = async (id: string) => {
    if (id === key) {
      return new Promise<string | null>((resolve) => {
        pendingReads.push(resolve);
      });
    }
    return originalGetItem(id);
  };

  try {
    // Path 1: hydrate starts first, then rememberBrowserProfile runs before read settles.
    const store = createBrowserProfiles(key);
    store.hydrateBrowserProfiles();
    expect(store.rememberBrowserProfile("Personal")).toBe(true);
    expect(store.browserSavedProfiles()).toEqual(["Personal"]);
    expect(await readJson(originalGetItem, key)).toEqual(["Work"]);

    const firstRead = pendingReads.shift();
    expect(firstRead).toBeDefined();
    firstRead?.(JSON.stringify(["Work"]));
    await settle();
    expect(store.browserSavedProfiles()).toEqual(["Personal", "Work"]);
    expect(await readJson(originalGetItem, key)).toEqual(["Personal", "Work"]);

    // Path 2: rememberBrowserProfile runs BEFORE hydrateBrowserProfiles was ever called
    // (e.g. opening a named browser tab on cold start).
    await Storage.setItem(key, JSON.stringify(["Work"]));
    const cold = createBrowserProfiles(key);
    expect(cold.rememberBrowserProfile("Personal")).toBe(true);
    expect(cold.browserSavedProfiles()).toEqual(["Personal"]);
    expect(await readJson(originalGetItem, key)).toEqual(["Work"]);

    const secondRead = pendingReads.shift();
    expect(secondRead).toBeDefined();
    secondRead?.(JSON.stringify(["Work"]));
    await settle();
    expect(cold.browserSavedProfiles()).toEqual(["Personal", "Work"]);
    expect(await readJson(originalGetItem, key)).toEqual(["Personal", "Work"]);

    // Reload from storage: both profiles survive.
    Storage.getItem = originalGetItem;
    const reloaded = createBrowserProfiles(key);
    reloaded.browserSavedProfiles();
    await settle();
    expect(reloaded.browserSavedProfiles()).toEqual(["Personal", "Work"]);
  } finally {
    Storage.getItem = originalGetItem;
    await Storage.removeItem(key);
  }
});

test("V19: corrupt stored browser profiles are not overwritten when remembering a new profile", async () => {
  const key = "yuki.test.browser-profiles.corrupt";
  await Storage.setItem(key, "{not-json");

  try {
    const store = createBrowserProfiles(key);
    expect(store.rememberBrowserProfile("Personal")).toBe(true);
    expect(store.browserSavedProfiles()).toEqual(["Personal"]);
    await settle();
    expect(await Storage.getItem(key)).toBe("{not-json");
  } finally {
    await Storage.removeItem(key);
  }
});
