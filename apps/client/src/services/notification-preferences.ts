import { context } from "nsh";
import { createStoredSignal } from "./stored";

// Settings › Notifications, and a chat's mute, kept on this device. The host's unread counts
// are the same on every device; whether a banner, a chime or a badge is drawn is not.

const storageKey = "yuki.notifications.v1";

interface NotificationState {
  system: boolean;
  sound: boolean;
  badge: boolean;
  island: boolean;
  muted: readonly string[];
}

interface Stored {
  system?: boolean;
  sound?: boolean;
  badge?: boolean;
  island?: boolean;
  muted?: string[];
}

const defaults: NotificationState = {
  system: false,
  sound: false,
  // The icon badge is on until this device turns it off: it needs no prompt of its own.
  badge: true,
  // The island too: it says nothing while nothing waits, so it is on until it is sent away.
  island: true,
  muted: [],
};

function parseNotifications(raw: string): NotificationState | undefined {
  try {
    const saved = JSON.parse(raw) as Stored;
    if (!saved || typeof saved !== "object") {
      return undefined;
    }
    return {
      system:
        typeof saved.system === "boolean" ? saved.system : defaults.system,
      sound: typeof saved.sound === "boolean" ? saved.sound : defaults.sound,
      badge: typeof saved.badge === "boolean" ? saved.badge : defaults.badge,
      island:
        typeof saved.island === "boolean" ? saved.island : defaults.island,
      muted: Array.isArray(saved.muted)
        ? saved.muted.filter((id): id is string => typeof id === "string")
        : defaults.muted,
    };
  } catch {
    return undefined;
  }
}

export function createNotificationPreferences() {
  const stored = createStoredSignal<NotificationState>({
    key: storageKey,
    initial: defaults,
    eager: true,
    parse: parseNotifications,
  });
  const patch = (next: Partial<NotificationState>): void => {
    stored.set({ ...stored.get(), ...next });
  };
  return {
    system: () => stored.get().system,
    sound: () => stored.get().sound,
    badge: () => stored.get().badge,
    /**
     * The line at the top of the window (`components/island.tsx`). It is a surface of this device,
     * as the badge is: the host's counts are the same everywhere, whether the line is drawn is not.
     */
    island: () => stored.get().island,
    setSystem(next: boolean): void {
      patch({ system: next });
    },
    setSound(next: boolean): void {
      patch({ sound: next });
    },
    setBadge(next: boolean): void {
      patch({ badge: next });
    },
    setIsland(next: boolean): void {
      patch({ island: next });
    },
    muted: (id: string) => stored.get().muted.includes(id),
    setMuted(id: string, next: boolean): void {
      const current = stored.get().muted;
      if (next === current.includes(id)) {
        return;
      }
      patch({
        muted: next ? [...current, id] : current.filter((one) => one !== id),
      });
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
