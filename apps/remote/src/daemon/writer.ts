/*
 * Frames to one socket, honoring its backpressure: small control frames may queue, and a
 * record frame never does (the daemon's pump asks before it writes one, `daemon.ts`).
 */
import type { Socket } from "node:net";

export class Writer {
  readonly onWritable = new Set<() => void>();
  #queue: Buffer[] = [];
  #queued = 0;
  #waiting = false;
  #ended = false;
  bytes = 0;
  frames = 0;
  maxQueued = 0;

  constructor(private readonly socket: Socket) {
    socket.on("drain", () => {
      this.#waiting = false;
      this.#flush();
      const listeners = [...this.onWritable];
      for (const listener of listeners) {
        listener();
      }
    });
    socket.on("close", () => {
      this.#ended = true;
      this.#queue = [];
      this.#queued = 0;
    });
  }

  /** Whether the next record frame can go straight out. */
  get writable(): boolean {
    return !this.#waiting && !this.#ended && this.#queue.length === 0;
  }

  get queuedBytes(): number {
    return this.#queued;
  }

  #flush(): void {
    if (this.#waiting || this.#ended) {
      return;
    }
    while (this.#queue.length > 0) {
      const frame = this.#queue.shift() as Buffer;
      this.#queued -= frame.length;
      this.frames += 1;
      this.bytes += frame.length;
      if (!this.socket.write(frame)) {
        this.#waiting = true;
        return;
      }
    }
  }

  /** Write one frame; true when the socket took it and can take the next at once. */
  write(frame: Buffer): boolean {
    if (this.#ended) {
      return false;
    }
    if (this.#waiting || this.#queue.length > 0) {
      this.#queue.push(frame);
      this.#queued += frame.length;
      this.maxQueued = Math.max(this.maxQueued, this.#queued);
      this.#flush();
      return false;
    }
    this.frames += 1;
    this.bytes += frame.length;
    if (!this.socket.write(frame)) {
      this.#waiting = true;
      return false;
    }
    return true;
  }
}
