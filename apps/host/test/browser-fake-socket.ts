import type { CdpSocket } from "@yuki/browser-engine";

interface CommandTarget {
  handleCommand(socket: FakeCdpSocket, raw: string): void;
}

export class FakeCdpSocket implements CdpSocket {
  readonly #server: CommandTarget;
  readonly #onMsg = new Set<(data: string) => void>();
  readonly #onClose = new Set<(code: number, reason: string) => void>();
  readonly #onErr = new Set<(error: Error) => void>();
  #closed = false;

  public constructor(server: CommandTarget) {
    this.#server = server;
  }

  public send(data: string): void {
    if (this.#closed) {
      return;
    }
    queueMicrotask(() => {
      if (!this.#closed) {
        this.#server.handleCommand(this, data);
      }
    });
  }

  public deliver(data: string): void {
    if (this.#closed) {
      return;
    }
    const handlers = [...this.#onMsg];
    for (const fn of handlers) {
      fn(data);
    }
  }

  public close(code = 1000, reason = ""): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    const handlers = [...this.#onClose];
    for (const fn of handlers) {
      fn(code, reason);
    }
  }

  public onMessage(handler: (data: string) => void): () => void {
    this.#onMsg.add(handler);
    return () => {
      this.#onMsg.delete(handler);
    };
  }

  public onClose(handler: (code: number, reason: string) => void): () => void {
    this.#onClose.add(handler);
    return () => {
      this.#onClose.delete(handler);
    };
  }

  public onError(handler: (error: Error) => void): () => void {
    this.#onErr.add(handler);
    return () => {
      this.#onErr.delete(handler);
    };
  }
}
