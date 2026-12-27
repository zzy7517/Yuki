/** Keep a registered close callback alive so a test can deliver it after local close. */
export function delayedCloseSocket() {
  type CloseListener = (event: unknown) => void;
  let ready: ((listener: CloseListener) => void) | undefined = undefined;
  const listening = new Promise<CloseListener>((resolve) => {
    ready = resolve;
  });
  class DelayedSocket {
    addEventListener(type: string, fn: CloseListener): void {
      if (type === "close") {
        ready?.(fn);
      }
    }

    close(): void {}
  }
  return { DelayedSocket, listening };
}
