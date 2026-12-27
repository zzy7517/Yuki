/**
 * Whether the app shows the workspace or the connection page.
 *
 * After the first successful connection the workspace stays mounted through
 * disconnects and retries. ReconnectingBanner shows the outage without losing
 * the open conversation, task or settings.
 */
interface WorkspaceGateState {
  /** The wire is open right now. */
  connected: boolean;
  /** This run has been online at least once. */
  everConnected: boolean;
  /** The web workspace has had its least time on screen, so nothing flashes. */
  settled: boolean;
}

export function showsWorkspace(state: WorkspaceGateState): boolean {
  if (!state.settled) {
    return false;
  }
  return state.connected || state.everConnected;
}
