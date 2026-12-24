// Shared in-memory fakes for the replays. FakeCdpServer is copied verbatim in behaviour from
// packages/browser-engine/test/fake-cdp.ts (the test file imports vitest and cannot be imported).
// Nothing here opens a socket, a file, or a process.

export interface RecordedCdpCall {
  readonly id: number;
  readonly method: string;
  readonly sessionId?: string;
  readonly params?: Record<string, unknown>;
}

export type FakeCdpHandler = (
  call: RecordedCdpCall,
  server: FakeCdpServer,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

export class FakeCdpServer {
  public readonly calls: RecordedCdpCall[] = [];
  readonly #messageListeners = new Set<(data: string) => void>();
  readonly #closeListeners = new Set<(code: number, reason: string) => void>();
  readonly #errorListeners = new Set<(error: Error) => void>();
  readonly #handlers = new Map<string, FakeCdpHandler>();
  #closed = false;

  public onCommand(method: string, handler: FakeCdpHandler): void {
    this.#handlers.set(method, handler);
  }

  public emitEvent(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
  ): void {
    if (this.#closed) {
      return;
    }
    const payload = JSON.stringify({
      method,
      params,
      ...(sessionId !== undefined ? { sessionId } : {}),
    });
    for (const listener of this.#messageListeners) {
      listener(payload);
    }
  }

  public emitRaw(raw: string): void {
    if (this.#closed) {
      return;
    }
    for (const listener of this.#messageListeners) {
      listener(raw);
    }
  }

  public disconnect(code = 1006, reason = "server_closed"): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    for (const listener of this.#closeListeners) {
      listener(code, reason);
    }
  }

  public createSocket(): {
    send: (data: string) => void;
    close: (code?: number, reason?: string) => void;
    onMessage: (handler: (data: string) => void) => () => void;
    onClose: (handler: (code: number, reason: string) => void) => () => void;
    onError: (handler: (error: Error) => void) => () => void;
  } {
    return {
      send: (data: string): void => {
        if (this.#closed) {
          throw new Error("Socket is closed");
        }
        const parsed: unknown = JSON.parse(data);
        if (
          typeof parsed !== "object" ||
          parsed === null ||
          Array.isArray(parsed)
        ) {
          return;
        }
        const record: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(parsed)) {
          record[k] = v;
        }
        const id = typeof record.id === "number" ? record.id : 0;
        const method = typeof record.method === "string" ? record.method : "";
        const sessionId =
          typeof record.sessionId === "string" ? record.sessionId : undefined;
        const rawParams = record.params;
        let params: Record<string, unknown> | undefined = undefined;
        if (
          typeof rawParams === "object" &&
          rawParams !== null &&
          !Array.isArray(rawParams)
        ) {
          params = {};
          for (const [k, v] of Object.entries(rawParams)) {
            params[k] = v;
          }
        }
        const call: RecordedCdpCall = {
          id,
          method,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(params !== undefined ? { params } : {}),
        };
        this.calls.push(call);
        void this.#dispatchCall(call);
      },
      close: (code = 1000, reason = ""): void => {
        this.disconnect(code, reason);
      },
      onMessage: (handler): (() => void) => {
        this.#messageListeners.add(handler);
        return (): void => {
          this.#messageListeners.delete(handler);
        };
      },
      onClose: (handler): (() => void) => {
        this.#closeListeners.add(handler);
        return (): void => {
          this.#closeListeners.delete(handler);
        };
      },
      onError: (handler): (() => void) => {
        this.#errorListeners.add(handler);
        return (): void => {
          this.#errorListeners.delete(handler);
        };
      },
    };
  }

  async #dispatchCall(call: RecordedCdpCall): Promise<void> {
    const handler = this.#handlers.get(call.method);
    try {
      const result = handler !== undefined ? await handler(call, this) : {};
      if (!this.#closed) {
        this.emitRaw(JSON.stringify({ id: call.id, result }));
      }
    } catch (error: unknown) {
      if (!this.#closed) {
        const message = error instanceof Error ? error.message : String(error);
        this.emitRaw(
          JSON.stringify({
            id: call.id,
            error: { code: -32_000, message },
          }),
        );
      }
    }
  }
}

/** Parks one CDP reply until released; `entered` tells when the real code reached it. */
export class Hold {
  readonly #entered = Promise.withResolvers<void>();
  readonly #released = Promise.withResolvers<void>();
  #count = 0;

  public get entered(): Promise<void> {
    return this.#entered.promise;
  }

  public get count(): number {
    return this.#count;
  }

  public get promise(): Promise<void> {
    return this.#released.promise;
  }

  public enter(): void {
    this.#count += 1;
    this.#entered.resolve();
  }

  public release(): void {
    this.#released.resolve();
  }
}

/** Drains microtasks only (no timers). */
export async function settle(turns = 40): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

export function describeError(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return `${typeof code === "string" ? `${code}: ` : ""}${error.message}`;
  }
  return String(error);
}

/** Same shape as createMockCdpServer() in test/engine-lifecycle.test.ts:16-38, plus a main frame id per session. */
export function makeMockServer(): FakeCdpServer {
  const server = new FakeCdpServer();
  let targetSeq = 1;
  let sessionSeq = 1;
  let contextSeq = 1;
  const frameBySession = new Map<string, string>();

  server.onCommand("Target.createBrowserContext", () => ({
    browserContextId: `ctx_${String(contextSeq++)}`,
  }));
  server.onCommand("Target.disposeBrowserContext", () => ({}));
  server.onCommand("Target.createTarget", () => ({
    targetId: `tgt_${String(targetSeq++)}`,
  }));
  server.onCommand("Target.attachToTarget", () => {
    const sessionId = `sess_${String(sessionSeq++)}`;
    frameBySession.set(sessionId, `frame_${sessionId}`);
    return { sessionId };
  });
  server.onCommand("Target.closeTarget", () => ({ success: true }));
  server.onCommand("Page.getFrameTree", (call) => {
    const frameId =
      call.sessionId !== undefined
        ? (frameBySession.get(call.sessionId) ?? "main")
        : "main";
    return { frameTree: { frame: { id: frameId } } };
  });
  server.onCommand("Page.getNavigationHistory", () => ({
    currentIndex: 0,
    entries: [{ id: 1, url: "about:blank", title: "" }],
  }));
  return server;
}

/**
 * Runs `main` and then ends the process, so nothing is left running. The watchdog is a referenced
 * timer: it keeps the loop alive while the script waits on the code's own unref'd timers (load
 * waiters), and kills the script if it does not finish in time.
 */
export function run(main: () => Promise<void>, maxMs = 8000): void {
  const watchdog = setTimeout(() => {
    console.error("WATCHDOG: script did not finish in time; exiting");
    process.exit(2);
  }, maxMs);
  main().then(
    () => {
      clearTimeout(watchdog);
      process.exit(process.exitCode ?? 0);
    },
    (error: unknown) => {
      console.error("SCRIPT ERROR", error);
      clearTimeout(watchdog);
      process.exit(1);
    },
  );
}
