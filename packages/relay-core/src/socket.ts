export type RawData = Buffer | ArrayBuffer | Buffer[];

/** The common surface of ws and the Worker's WebSocket adapter. */
export interface RelaySocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  on(event: "message", fn: (data: RawData, binary: boolean) => void): void;
  on(event: "close", fn: (code: number, reason: Buffer) => void): void;
  on(event: "error", fn: () => void): void;
  once(event: "message", fn: (data: RawData) => void): void;
  once(event: "close" | "error", fn: () => void): void;
  send(data: string): void;
  send(data: Buffer, options: { binary: boolean }): void;
  close(code: number, reason: string): void;
  pause(): void;
  resume(): void;
  terminate(): void;
}

export const OPEN = 1;
export const CONNECTING = 0;
export const CLOSED = 3;

/** Timers in the Worker are numeric. Node timers must not pin the process. */
export function unref(timer: NodeJS.Timeout | number): void {
  if (typeof timer !== "number") {
    timer.unref();
  }
}
