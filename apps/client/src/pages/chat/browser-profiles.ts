/**
 * Shared persisted catalog of user-created named browser profiles (`yuki.browserProfiles`).
 * Always keeps `"default"` as the built-in shared global profile and validates every explicit
 * profile token with `isValidBrowserProfileName`.
 */
import {
  BROWSER_DEFAULT_PROFILE,
  isValidBrowserProfileName,
  type BrowserProfileView,
} from "@yuki/client-contracts";
import { signal, Storage, untracked } from "nsh";
import { uiText } from "../../i18n";
import { readStored } from "../../services/stored";

const PROFILES_STORAGE_KEY = "yuki.browserProfiles";
const MAX_SAVED_PROFILES = 24;

type HydrationState = "idle" | "loading" | "ready" | "failed";

function parseBrowserProfileList(items: readonly unknown[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (
      typeof item === "string" &&
      item !== BROWSER_DEFAULT_PROFILE &&
      isValidBrowserProfileName(item) &&
      !seen.has(item)
    ) {
      seen.add(item);
      out.push(item);
      if (out.length >= MAX_SAVED_PROFILES) {
        break;
      }
    }
  }
  return out;
}

export function parseSavedBrowserProfiles(
  raw: string | null | undefined,
): readonly string[] {
  if (raw === null || raw === undefined || raw === "") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parseBrowserProfileList(parsed);
  } catch {
    return [];
  }
}

export interface BrowserProfilesStore {
  hydrateBrowserProfiles: () => void;
  browserSavedProfiles: () => readonly string[];
  rememberBrowserProfile: (name: string) => boolean;
}

export function createBrowserProfiles(
  storageKey = PROFILES_STORAGE_KEY,
): BrowserProfilesStore {
  const savedProfiles = signal<readonly string[]>([]);
  let hydrationState: HydrationState = "idle";
  let dirty = false;
  let writeTail: Promise<void> = Promise.resolve();

  async function persistAfter(previous: Promise<void>): Promise<void> {
    await previous;
    if (hydrationState !== "ready" || !dirty) {
      return;
    }
    dirty = false;
    const serialized = JSON.stringify(untracked(savedProfiles));
    try {
      await Storage.setItem(storageKey, serialized);
    } catch {
      // Ignore storage write failure; in-memory catalog remains intact.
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
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        hydrationState = "failed";
        return;
      }
      const loaded = parseBrowserProfileList(parsed);
      if (loaded.length > 0) {
        const merged = [...untracked(savedProfiles)];
        for (const name of loaded) {
          if (!merged.includes(name) && merged.length < MAX_SAVED_PROFILES) {
            merged.push(name);
          }
        }
        savedProfiles.set(merged);
      }
      hydrationState = "ready";
      if (dirty) {
        flush();
      }
    } catch {
      hydrationState = "failed";
    }
  }

  function hydrate(): void {
    if (hydrationState !== "idle") {
      return;
    }
    hydrationState = "loading";
    void hydrateFromStorage();
  }

  function saved(): readonly string[] {
    hydrate();
    return savedProfiles();
  }

  function remember(name: string): boolean {
    const trimmed = name.trim();
    if (trimmed === BROWSER_DEFAULT_PROFILE) {
      return true;
    }
    if (!isValidBrowserProfileName(trimmed)) {
      return false;
    }
    hydrate();
    const current = untracked(savedProfiles);
    if (!current.includes(trimmed)) {
      const next = [trimmed, ...current].slice(0, MAX_SAVED_PROFILES);
      savedProfiles.set(next);
      dirty = true;
      flush();
    }
    return true;
  }

  return {
    hydrateBrowserProfiles: hydrate,
    browserSavedProfiles: saved,
    rememberBrowserProfile: remember,
  };
}

const defaultStore = createBrowserProfiles();

export function hydrateBrowserProfiles(): void {
  defaultStore.hydrateBrowserProfiles();
}

export function browserSavedProfiles(): readonly string[] {
  return defaultStore.browserSavedProfiles();
}

export function rememberBrowserProfile(name: string): boolean {
  return defaultStore.rememberBrowserProfile(name);
}

export function browserProfileLabel(profile: BrowserProfileView): string {
  if (profile.kind === "incognito") {
    return uiText("browserProfileIncognito");
  }
  if (profile.name === BROWSER_DEFAULT_PROFILE) {
    return uiText("browserProfileDefault");
  }
  return profile.name;
}
