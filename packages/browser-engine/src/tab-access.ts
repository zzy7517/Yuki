/** Live per-tab checks. Child controllers must re-read ownership and taint across awaits. */
import type { CdpSession } from "./cdp-session";
import type { ScreencastController } from "./screencast";

export interface TabAccess {
  readonly session: CdpSession;
  assertOpen(): void;
  touch(): void;
  secretTaint(): boolean;
}

export interface TabInteraction extends TabAccess {
  readonly screencast: ScreencastController;
  isDisposed(): boolean;
  releaseRemoteObject(id: string): Promise<void>;
}
