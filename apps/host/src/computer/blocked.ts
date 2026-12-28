/**
 * What the host refuses before it asks the helper, so a forbidden target is never resolved into
 * an action and a dangerous chord is never pressed. The helper keeps the same lists and checks
 * them itself (`BlockedTargets` in its core); this copy is the host's own line, and what it says
 * is a code the model is told, not a sentence for a person.
 *
 * A target is matched by bundle id: stable across versions and languages, where an app's name is
 * neither. One that carries no bundle id is refused too: unknown is not allowed.
 *
 * The list is the helper's, kept the same id for id (`computer-protocol.test.ts` reads the Swift
 * source and holds this to it), and matched without regard to case, as the helper matches it.
 */

/** The helper's own bundle id (`scripts/mac-computer-use.mjs`): never a target. */
export const HELPER_BUNDLE_ID = "dev.yuki.computer-use";

/**
 * Yuki itself: the card that approves an app, the settings page that loosens these rules and the
 * four digits that guard them are all drawn on its window.
 */
export const YUKI_BUNDLE_ID = "dev.yuki.client";

/** Why a target is forbidden, as a code; each names the part of the list that caught it. */
export type BlockedReason =
  | "system_settings"
  | "lock_screen"
  | "authorization_dialog"
  | "keychain"
  | "password_manager"
  | "dock"
  | "launchpad"
  | "notification_center"
  | "control_center"
  | "spotlight"
  | "screen_saver"
  | "yuki"
  | "helper";

const LIST: ReadonlyMap<BlockedReason, readonly string[]> = new Map([
  // System Settings and its panes.
  [
    "system_settings",
    [
      "com.apple.systempreferences",
      "com.apple.preference.general",
      "com.apple.systempreferences.extension",
    ],
  ],
  // The lock screen, the login window and fast user switching are all loginwindow's, which
  // WindowServer draws.
  ["lock_screen", ["com.apple.loginwindow", "com.apple.windowserver"]],
  // Authorization (TCC) prompts, the local authentication agent, the keychain's own prompts and
  // the system's own alert panels.
  [
    "authorization_dialog",
    [
      "com.apple.SecurityAgent",
      "com.apple.UserNotificationCenter",
      "com.apple.localauthentication.uiagent",
      "com.apple.coreauthui",
      "com.apple.passphraseagent",
      "com.apple.passwordbreachagent",
      "com.apple.security.keychain-circle-notification",
      "com.apple.accessibility.universalaccessauthwarn",
      "com.apple.universalaccessauthwarn",
      "com.apple.tcc.authorizationpromptservice",
      "com.apple.tccd",
    ],
  ],
  // Keychain prompts are SecurityAgent's; Keychain Access is the app.
  ["keychain", ["com.apple.keychainaccess"]],
  [
    "password_manager",
    [
      "com.apple.Passwords",
      "com.1password.1password",
      "com.1password.safari",
      "com.agilebits.onepassword7",
      "com.agilebits.onepassword-osx",
      "com.bitwarden.desktop",
      "com.lastpass.lastpass",
      "com.dashlane.dashlanephonefinal",
      "com.dashlane.Dashlane",
      "org.keepassxc.KeePassXC",
      "me.proton.pass.electron",
      "me.proton.pass.catalyst",
      "com.nordsec.nordpass",
      "in.sinew.enpass-desktop",
    ],
  ],
  ["dock", ["com.apple.dock"]],
  // Launchpad up to macOS 15; `Apps` replaces it from macOS 26.
  ["launchpad", ["com.apple.launchpad", "com.apple.Apps"]],
  ["notification_center", ["com.apple.notificationcenterui"]],
  ["control_center", ["com.apple.controlcenter"]],
  ["spotlight", ["com.apple.Spotlight"]],
  // The screen saver runs in loginwindow today; the engine is the older home.
  [
    "screen_saver",
    [
      "com.apple.ScreenSaver.Engine",
      "com.apple.ScreenSaverEngine",
      "com.apple.ScreenSaver",
    ],
  ],
  ["yuki", [YUKI_BUNDLE_ID]],
  ["helper", [HELPER_BUNDLE_ID]],
]);

/** The list as one lookup, lowercased, for a code rather than a loop at each call. */
const BY_BUNDLE_ID: ReadonlyMap<string, BlockedReason> = new Map(
  [...LIST].flatMap(([reason, ids]) =>
    ids.map((id) => [id.toLowerCase(), reason] as const),
  ),
);

/**
 * Whether a bundle id is on the list, and why. A target with no bundle id is refused: the host
 * cannot say what it is, and unknown is not allowed. Matched without regard to case.
 */
export function blockedBundle(
  bundleId: string | null | undefined,
): BlockedReason | "unknown" | null {
  if (bundleId === null || bundleId === undefined || bundleId === "") {
    return "unknown";
  }
  return BY_BUNDLE_ID.get(bundleId.toLowerCase()) ?? null;
}

/**
 * A chord in the helper's notation (xdotool's: `cmd+s`, `ctrl+alt+Delete`), read into its
 * canonical modifiers and key. Undefined when it is not a chord: the caller refuses it.
 */
export interface Combo {
  /** Canonical names, sorted: `cmd`, `ctrl`, `fn`, `opt`, `shift`. */
  readonly modifiers: readonly string[];
  /** Lower case, `escape` for `esc`. */
  readonly key: string;
}

const MODIFIER_ALIASES: ReadonlyMap<string, string> = new Map([
  ["cmd", "cmd"],
  ["command", "cmd"],
  ["meta", "cmd"],
  ["super", "cmd"],
  ["ctrl", "ctrl"],
  ["control", "ctrl"],
  ["shift", "shift"],
  ["opt", "opt"],
  ["option", "opt"],
  ["alt", "opt"],
  ["fn", "fn"],
  ["function", "fn"],
]);

export function normalizeCombo(combo: string): Combo | undefined {
  const parts = combo
    .toLowerCase()
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  if (parts.length === 0) {
    return undefined;
  }
  const modifiers = new Set<string>();
  const keys = parts.filter((part) => {
    const modifier = MODIFIER_ALIASES.get(part);
    if (modifier === undefined) {
      return true;
    }
    modifiers.add(modifier);
    return false;
  });
  // A chord is one key with modifiers, not modifiers alone, and not two keys.
  if (keys.length !== 1) {
    return undefined;
  }
  const [named] = keys;
  if (named === undefined) {
    return undefined;
  }
  return {
    modifiers: [...modifiers].toSorted(),
    key: named === "esc" ? "escape" : named,
  };
}

/** Every bundle id on the list, lowercased; what is held to the helper's own list. */
export const BLOCKED_BUNDLE_IDS: readonly string[] = [
  ...BY_BUNDLE_ID.keys(),
].toSorted();

/**
 * Keys that are a machine's, not an app's: power, sleep, and the discs. The helper's own list
 * is the same one.
 */
export const MACHINE_KEYS: ReadonlySet<string> = new Set([
  "power",
  "eject",
  "sleep",
  "suspend",
  "hibernate",
  "reboot",
  "shutdown",
  "restart",
  "logoff",
  "logout",
  "lock",
]);

/**
 * Whether a chord is on the dangerous list: quitting, logging out, locking, shutting down, and
 * force quit (orca's list). `cmd+q` and its variants are quit and log out, `cmd+opt+escape` is
 * force quit, `ctrl+cmd+q` is the lock screen, and a power or eject key is the machine's.
 */
export function blockedCombo(combo: Combo): boolean {
  const has = (modifier: string): boolean => combo.modifiers.includes(modifier);
  if (MACHINE_KEYS.has(combo.key)) {
    return true;
  }
  if (has("cmd") && combo.key === "q") {
    return true;
  }
  return has("cmd") && has("opt") && combo.key === "escape";
}
