import type { ThemeColors } from "@yuki/client-contracts/themes";
import { effect, mount, Storage, View } from "nsh";
import { expect, test } from "nsh/test";
import { addLocalTheme, localThemes } from "../src/components/local-themes";
import { sectionFolded, setSectionFolded } from "../src/navigation/group-fold";
import {
  foldedProjects,
  foldProjects,
} from "../src/navigation/group-sort-preference";
import { createBrowserHostBridge } from "../src/services/browser-host-bridge";
import { createHost } from "../src/services/host";
import { createNotificationPreferences } from "../src/services/notification-preferences";
import { createStoredSignal } from "../src/services/stored";

function makePalette(fill: string): ThemeColors {
  return {
    base: fill,
    mantle: fill,
    surface0: fill,
    surface2: fill,
    overlay1: fill,
    overlay2: fill,
    subtext0: fill,
    subtext1: fill,
    text: fill,
    red: fill,
    peach: fill,
    yellow: fill,
    green: fill,
    teal: fill,
    sapphire: fill,
    blue: fill,
    mauve: fill,
    lavender: fill,
    pink: fill,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: Error) => void;
} {
  const box: {
    resolve?: (value: T) => void;
    reject?: (reason: Error) => void;
  } = {};
  const promise = new Promise<T>((resolve, reject) => {
    box.resolve = resolve;
    box.reject = reject;
  });
  return {
    promise,
    resolve: (value: T): void => {
      box.resolve?.(value);
    },
    reject: (reason: Error): void => {
      box.reject?.(reason);
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 25);
  });
}

test("notification preferences mutation before async hydration resolves preserves previously stored toggles and muted chats", async () => {
  await Storage.setItem(
    "yuki.notifications.v1",
    JSON.stringify({
      system: false,
      sound: true,
      badge: false,
      island: false,
      muted: ["conv-existing"],
    }),
  );

  const prefs = createNotificationPreferences();
  // Mutate two fields synchronously before eager Storage.getItem resolves.
  prefs.setSystem(true);
  prefs.setMuted("conv-new", true);
  // Immediate optimistic feedback in memory:
  expect(prefs.system()).toBe(true);
  expect(prefs.muted("conv-new")).toBe(true);

  await flushMicrotasks();

  // Hydrated fields must survive alongside the pre-hydration user edits!
  expect(prefs.system()).toBe(true);
  expect(prefs.sound()).toBe(true);
  expect(prefs.badge()).toBe(false);
  expect(prefs.island()).toBe(false);
  expect(prefs.muted("conv-existing")).toBe(true);
  expect(prefs.muted("conv-new")).toBe(true);

  const savedRaw = await Storage.getItem("yuki.notifications.v1");
  expect(savedRaw).not.toBeNull();
  const saved: unknown = JSON.parse(savedRaw ?? "{}");
  expect(saved).toEqual({
    system: true,
    sound: true,
    badge: false,
    island: false,
    muted: ["conv-existing", "conv-new"],
  });
});

test("browser host bridge setEnabled and updateConfig before loadStored resolves preserve other hosts and saved config", async () => {
  const loadGate = deferred<string | null>();
  const firstWriteGate = deferred<void>();
  const writes: string[] = [];

  const ref: { bridge?: ReturnType<typeof createBrowserHostBridge> } = {};
  const dispose = mount(() => {
    const host = createHost();
    host.address.set({ origin: "http://host-b.invalid:7000" });
    ref.bridge = createBrowserHostBridge(host, {
      canRun: true,
      loadStored: async () => loadGate.promise,
      saveStored: async (raw) => {
        writes.push(raw);
        if (writes.length === 1) {
          await firstWriteGate.promise;
        }
      },
    });
    return <View />;
  });

  try {
    const bridge = ref.bridge;
    if (bridge === undefined) {
      throw new Error("bridge did not initialize");
    }

    // User toggles Host B ON and edits label before slow disk hydration completes.
    bridge.setEnabled(true);
    bridge.updateConfig({ label: "Studio Mac" });
    expect(bridge.enabled()).toBe(true);
    expect(bridge.label()).toBe("Studio Mac");

    // Disk resolves with Host A already opted in and attach mode/port configured.
    loadGate.resolve(
      JSON.stringify({
        enabledHosts: ["http://host-a.invalid:7000"],
        mode: "attach",
        attachPort: 9333,
        label: "Old Label",
      }),
    );
    await flushMicrotasks();

    expect(bridge.enabled()).toBe(true);
    expect(bridge.mode()).toBe("attach");
    expect(bridge.attachPort()).toBe(9333);
    expect(bridge.label()).toBe("Studio Mac");

    // Rapid post-hydration writes must serialize cleanly so the final stored state wins.
    bridge.updateConfig({ attachPort: 9444 });
    bridge.updateConfig({ attachPort: 9555 });
    firstWriteGate.resolve();
    await flushMicrotasks();

    const lastRaw = writes.at(-1);
    expect(lastRaw).toBeDefined();
    expect(JSON.parse(lastRaw ?? "{}")).toEqual({
      enabledHosts: [
        "http://host-a.invalid:7000",
        "http://host-b.invalid:7000",
      ],
      mode: "attach",
      attachPort: 9555,
      label: "Studio Mac",
    });
  } finally {
    dispose();
  }
});

test("local-themes, group-fold, and foldedProjects mutations before hydration preserve previously saved items", async () => {
  await Storage.setItem(
    "yuki.appearance.local-themes.v1",
    JSON.stringify([
      {
        id: "local-existing",
        name: "Existing Theme",
        dark: makePalette("#111111"),
      },
    ]),
  );
  await Storage.setItem(
    "yuki.groups-folded.v1",
    JSON.stringify({ archived: false }),
  );
  await Storage.setItem(
    "yuki.sidebar.folded-projects.v1",
    JSON.stringify(["proj-a"]),
  );

  // Mutate each composite store synchronously before its lazy Storage.getItem resolves.
  addLocalTheme({
    id: "local-added",
    name: "Added Theme",
    dark: makePalette("#222222"),
  });
  setSectionFolded("working", true);
  foldProjects(["proj-b"], true);

  await flushMicrotasks();

  expect(localThemes().map((theme) => theme.id)).toEqual([
    "local-existing",
    "local-added",
  ]);
  expect(sectionFolded("working")).toBe(true);
  expect(sectionFolded("archived")).toBe(false);
  expect(foldedProjects.get()).toEqual(["proj-a", "proj-b"]);

  // Verify persistence on disk as well.
  const persistedFold = await Storage.getItem("yuki.groups-folded.v1");
  expect(JSON.parse(persistedFold ?? "{}")).toEqual({
    archived: false,
    working: true,
  });
  const persistedProjects = await Storage.getItem(
    "yuki.sidebar.folded-projects.v1",
  );
  expect(JSON.parse(persistedProjects ?? "[]")).toEqual(["proj-a", "proj-b"]);
});

test("createStoredSignal replays pre-hydration no-op-on-default updates and avoids clobbering storage on read failure", async () => {
  // Case 1: unmuting an item that is present on disk (but absent in initial default) before load resolves.
  const readGate = deferred<string | null>();
  const writes: string[] = [];
  const listPref = createStoredSignal<readonly string[]>({
    key: "yuki.test.noop-on-default",
    initial: [],
    parse: (raw) => {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((item): item is string => typeof item === "string")
        : undefined;
    },
    read: async () => readGate.promise,
    write: async (raw) => {
      writes.push(raw);
    },
  });

  // Removing "a" from default [] is a no-op optimistically, but must still run against loaded ["a", "b"].
  listPref.update((current) => {
    const next = current.filter((item) => item !== "a");
    return next.length === current.length ? current : next;
  });
  expect(writes).toEqual([]);
  readGate.resolve(JSON.stringify(["a", "b"]));
  await flushMicrotasks();

  expect(listPref.get()).toEqual(["b"]);
  expect(writes).toEqual([JSON.stringify(["b"])]);

  // Case 2: if initial read fails with I/O error, buffered pre-hydration edits must not overwrite storage.
  const failGate = deferred<string | null>();
  const failedWrites: string[] = [];
  const errors: string[] = [];
  const failingPref = createStoredSignal<{ a: boolean; b: boolean }>({
    key: "yuki.test.read-error-no-clobber",
    initial: { a: false, b: false },
    parse: () => undefined,
    read: async () => failGate.promise,
    write: async (raw) => {
      failedWrites.push(raw);
    },
    onError: (op) => {
      errors.push(op);
    },
  });

  failingPref.update((current) => ({ ...current, a: true }));
  expect(failingPref.get()).toEqual({ a: true, b: false });
  failGate.reject(new Error("disk unavailable"));
  await flushMicrotasks();

  expect(errors).toEqual(["read"]);
  expect(failingPref.get()).toEqual({ a: true, b: false });
  expect(failedWrites).toEqual([]);
});

test("synchronous update() triggered during hydration apply() or reactive effect persists immediately", async () => {
  // Case 1: onApply synchronously calls update() during hydration.
  const readGate1 = deferred<string | null>();
  const writes1: string[] = [];
  const box1: {
    pref?: ReturnType<
      typeof createStoredSignal<{ migrated: boolean; v: number }>
    >;
  } = {};
  const pref1 = createStoredSignal<{ migrated: boolean; v: number }>({
    key: "yuki.test.sync-update-on-apply",
    initial: { migrated: false, v: 0 },
    parse: (raw) => {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null) {
        return undefined;
      }
      const v: unknown = Reflect.get(parsed, "v");
      const migrated: unknown = Reflect.get(parsed, "migrated");
      return typeof v === "number" && typeof migrated === "boolean"
        ? { migrated, v }
        : undefined;
    },
    read: async () => readGate1.promise,
    write: async (raw) => {
      writes1.push(raw);
    },
    onApply: (next) => {
      if (!next.migrated && next.v === 1) {
        box1.pref?.update((current) => ({ ...current, migrated: true }));
      }
    },
  });
  box1.pref = pref1;

  expect(pref1.get()).toEqual({ migrated: false, v: 0 });
  readGate1.resolve(JSON.stringify({ migrated: false, v: 1 }));
  await flushMicrotasks();

  expect(pref1.get()).toEqual({ migrated: true, v: 1 });
  expect(writes1).toEqual([JSON.stringify({ migrated: true, v: 1 })]);

  // Case 2: reactive effect subscribed to pref.get() synchronously calls update() when hydration resolves.
  const readGate2 = deferred<string | null>();
  const writes2: string[] = [];
  const pref2 = createStoredSignal<{ count: number; normalized: boolean }>({
    key: "yuki.test.sync-update-in-effect",
    initial: { count: 0, normalized: false },
    parse: (raw) => {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== "object" || parsed === null) {
        return undefined;
      }
      const count: unknown = Reflect.get(parsed, "count");
      const normalized: unknown = Reflect.get(parsed, "normalized");
      return typeof count === "number" && typeof normalized === "boolean"
        ? { count, normalized }
        : undefined;
    },
    read: async () => readGate2.promise,
    write: async (raw) => {
      writes2.push(raw);
    },
  });

  const dispose = mount(() => {
    effect(() => {
      const cur = pref2.get();
      if (cur.count > 0 && !cur.normalized) {
        pref2.update((state) => ({ ...state, normalized: true }));
      }
    });
    return <View />;
  });

  try {
    readGate2.resolve(JSON.stringify({ count: 5, normalized: false }));
    await flushMicrotasks();

    expect(pref2.get()).toEqual({ count: 5, normalized: true });
    expect(writes2).toEqual([JSON.stringify({ count: 5, normalized: true })]);
  } finally {
    dispose();
  }
});
