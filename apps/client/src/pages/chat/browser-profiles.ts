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

const savedProfiles = signal<readonly string[]>([]);
let hydrated = false;

export function parseSavedBrowserProfiles(
  raw: string | null | undefined,
): readonly string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const item of parsed) {
      if (
        typeof item === "string" &&
        item !== BROWSER_DEFAULT_PROFILE &&
        isValidBrowserProfileName(item) &&
        !seen.has(item)
      ) {
        seen.add(item);
        out.push(item);
        if (out.length >= MAX_SAVED_PROFILES) break;
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function hydrateBrowserProfiles(): void {
  if (hydrated) return;
  hydrated = true;
  void readStored(PROFILES_STORAGE_KEY)
    .then((raw) => {
      const loaded = parseSavedBrowserProfiles(raw);
      if (loaded.length === 0) return;
      const merged = [...untracked(savedProfiles)];
      for (const name of loaded) {
        if (!merged.includes(name) && merged.length < MAX_SAVED_PROFILES) {
          merged.push(name);
        }
      }
      savedProfiles.set(merged);
    })
    .catch(() => {});
}

export function browserSavedProfiles(): readonly string[] {
  hydrateBrowserProfiles();
  return savedProfiles();
}

export function rememberBrowserProfile(name: string): boolean {
  const trimmed = name.trim();
  if (trimmed === BROWSER_DEFAULT_PROFILE) return true;
  if (!isValidBrowserProfileName(trimmed)) return false;
  const current = untracked(savedProfiles);
  if (!current.includes(trimmed)) {
    const next = [trimmed, ...current].slice(0, MAX_SAVED_PROFILES);
    savedProfiles.set(next);
    void Storage.setItem(PROFILES_STORAGE_KEY, JSON.stringify(next)).catch(
      () => {},
    );
  }
  return true;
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
