import type { WebSocket } from "@cloudflare/workers-types/latest";
import { transport } from "@yuki/native/transport";
import type { RelaySocket } from "@yuki/relay-core";
import { RelayCloseCode, RELAY_LIMITS } from "@yuki/relay-contract";

type Listener =
  | ["message", (frame: Buffer, binary: boolean) => void]
  | ["close", (code: number, reason: Buffer) => void]
  | ["error", () => void];

// Workers do not expose TCP pause/resume or the outbound queue. Apply a
// per-direction token bucket instead, before passing frames to the splice.
export class WorkerSocket implements RelaySocket {
  readonly #maxPayload: number;
  readonly #socket: WebSocket;
  readonly bufferedAmount = 0;
  #bytes: number = RELAY_LIMITS.spliceMaxQueueBytes;
  #frames: number = RELAY_LIMITS.spliceMaxQueueFrames;
  #last = Date.now();

  constructor(socket: WebSocket, maxPayload: number) {
    this.#socket = socket;
    socket.binaryType = "arraybuffer";
    this.#maxPayload = maxPayload;
    socket.addEventListener("close", () => {
      socket.close();
    });
  }

  on(...args: Listener): void {
    this.#listen(args, false);
  }
  once(...args: Listener): void {
    this.#listen(args, true);
  }

  #listen([event, receive]: Listener, once: boolean): void {
    if (event === "close") {
      this.#socket.addEventListener(
        "close",
        ({ code, reason }) => {
          receive(code, Buffer.from(reason));
        },
        { once },
      );
      return;
    }
    if (event !== "message") {
      this.#socket.addEventListener(event, receive, { once });
      return;
    }
    this.#socket.addEventListener(
      "message",
      ({ data }: { data: unknown }) => {
        if (typeof data !== "string" && !(data instanceof ArrayBuffer)) {
          this.terminate();
          return;
        }
        const binary = typeof data !== "string";
        const size = binary ? data.byteLength : Buffer.byteLength(data);
        if (size > this.#maxPayload) {
          this.close(RelayCloseCode.OverloadedOrWedged, "frame_limit");
          return;
        }
        const now = Date.now();
        const elapsed = Math.max(0, now - this.#last);
        this.#last = now;
        this.#bytes = transport.yuki_relay_credit(
          this.#bytes,
          elapsed,
          RELAY_LIMITS.spliceMaxQueueBytes,
          size,
        );
        this.#frames = transport.yuki_relay_credit(
          this.#frames,
          elapsed,
          RELAY_LIMITS.spliceMaxQueueFrames,
          1,
        );
        if (this.#bytes < 0 || this.#frames < 0) {
          this.close(RelayCloseCode.OverloadedOrWedged, "rate_limit");
          return;
        }
        receive(binary ? Buffer.from(data) : Buffer.from(data, "utf8"), binary);
      },
      { once },
    );
  }

  get readyState(): number {
    return this.#socket.readyState;
  }
  send(data: string | Buffer, options?: { binary: boolean }): void {
    this.#socket.send(options?.binary === false ? data.toString() : data);
  }
  close(code: number, reason: string): void {
    this.#socket.close(code, reason);
  }
  terminate(): void {
    this.#socket.close();
  }
  pause(): void {
    this.close(RelayCloseCode.OverloadedOrWedged, "backpressure_limit");
  }
  resume(): void {}
}
