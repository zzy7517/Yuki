/*
 * Bridge for opening a Settings section from surfaces that do not own workspace navigation
 * (such as the composer's quick-messages picker). Mirrors `chat-opener.ts`.
 */
let opener: ((section?: string) => void) | undefined;

export function setSettingsOpener(
  open: ((section?: string) => void) | undefined,
): void {
  opener = open;
}

export function canOpenSettings(): boolean {
  return opener !== undefined;
}

export function openSettings(section?: string): void {
  opener?.(section);
}
