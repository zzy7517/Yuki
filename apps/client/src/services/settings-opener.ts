/*
 * Reactive bridge for opening a Settings section from surfaces that do not own workspace
 * navigation (such as the composer's quick-messages picker). Mirrors `chat-opener.ts`.
 */
import { signal } from "nsh";

export type SettingsShortcutSection = "Quick messages";

type SettingsOpener = (section?: SettingsShortcutSection) => void;

const opener = signal<SettingsOpener | undefined>(undefined);

export function setSettingsOpener(open: SettingsOpener | undefined): void {
  opener.set(open);
}

export function canOpenSettings(): boolean {
  return opener() !== undefined;
}

export function openSettings(section?: SettingsShortcutSection): void {
  opener()?.(section);
}
