import { context, signal, Storage } from "nsh";

// Settings › Notifications, and a chat's mute, kept on this device. The host's unread counts
// are the same on every device; whether a banner, a chime or a badge is drawn is not.

const storageKey = "yuki.notifications.v1";

interface Stored {
  system?: boolean;
  sound?: boolean;
  badge?: boolean;
  island?: boolean;
  muted?: string[];
}

export function createNotificationPreferences(): {
  system: () => boolean;
  sound: () => boolean;
  badge: () => boolean;
  island: () => boolean;
  setSystem(next: boolean): void;
  setSound(next: boolean): void;
  setBadge(next: boolean): void;
  setIsland(next: boolean): void;
  muted: (id: string) => boolean;
  setMuted(id: string, next: boolean): void;
} {
  const system = signal(false);
  const sound = signal(false);
  // The icon badge is on until this device turns it off: it needs no prompt of its own.
  const badge = signal(true);
  // The island too: it says nothing while nothing waits, so it is on until it is sent away.
  const island = signal(true);
  const mutedIds = signal<readonly string[]>([]);
  let changed = false;
  void Storage.getItem(storageKey)
    .then((raw) => {
      if (changed || !raw) {
        return;
      }
      const saved = JSON.parse(raw) as Stored;
      if (typeof saved.system === "boolean") {
        system.set(saved.system);
      }
      if (typeof saved.sound === "boolean") {
        sound.set(saved.sound);
      }
      if (typeof saved.badge === "boolean") {
        badge.set(saved.badge);
      }
      if (typeof saved.island === "boolean") {
        island.set(saved.island);
      }
      if (Array.isArray(saved.muted)) {
        mutedIds.set(saved.muted.filter((id) => typeof id === "string"));
      }
    })
    .catch(() => {});
  function persist(): void {
    changed = true;
    void Storage.setItem(
      storageKey,
      JSON.stringify({
        system: system(),
        sound: sound(),
        badge: badge(),
        island: island(),
        muted: mutedIds(),
      }),
    ).catch(() => {});
  }
  return {
    system: (): boolean => system(),
    sound: (): boolean => sound(),
    badge: (): boolean => badge(),
    /**
     * The line at the top of the window (`components/island.tsx`). It is a surface of this device,
     * as the badge is: the host's counts are the same everywhere, whether the line is drawn is not.
     */
    island: (): boolean => island(),
    setSystem(next: boolean): void {
      system.set(next);
      persist();
    },
    setSound(next: boolean): void {
      sound.set(next);
      persist();
    },
    setBadge(next: boolean): void {
      badge.set(next);
      persist();
    },
    setIsland(next: boolean): void {
      island.set(next);
      persist();
    },
    muted: (id: string): boolean => mutedIds().includes(id),
    setMuted(id: string, next: boolean): void {
      const current = mutedIds();
      if (next === current.includes(id)) {
        return;
      }
      mutedIds.set(
        next ? [...current, id] : current.filter((one) => one !== id),
      );
      persist();
    },
  };
}

type NotificationPreferencesValue = ReturnType<
  typeof createNotificationPreferences
>;

/** This device's notification switches; quiet defaults where nothing provides them. */
export const NotificationPreferences = context<NotificationPreferencesValue>({
  system: () => false,
  sound: () => false,
  badge: () => true,
  island: () => true,
  setSystem: () => {},
  setSound: () => {},
  setBadge: () => {},
  setIsland: () => {},
  muted: () => false,
  setMuted: () => {},
});
