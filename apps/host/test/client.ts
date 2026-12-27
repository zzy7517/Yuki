/*
 * A client for the tests: the real one. `@yuki/client-transport` is the Wire class the
 * clients hold (web, desktop, phone), over a real WebSocket; a test that goes through it goes
 * through what a user's client goes through.
 */
import {
  Wire,
  fromWebSocket,
  initialWireState,
  type WebSocketLike,
  type WireState,
} from "@yuki/client-transport";
import type { OperationResultOf } from "@yuki/client-contracts";
import WebSocket from "ws";

/** Test cases also send deliberately invalid payloads, which the host must refuse. */
interface Call {
  <Target extends string, Action extends string>(
    target: Target,
    action: Action,
    args?: unknown,
  ): Promise<OperationResultOf<Target, Action>>;
  <Given>(target: string, action: string, args?: unknown): Promise<Given>;
}

export interface Client {
  readonly wire: Wire;
  readonly call: Call;
  /** What the client holds, as its pages read it. */
  state(): WireState;
  /** Resolves when the host said hello. */
  greeted: Promise<void>;
  close(): void;
}

/** Open a client on a host's WebSocket (`ws://…/ws`), as a page or a script would. */
export function connect(
  url: string,
  headers: Record<string, string> = {},
  compactState?: (target: string) => boolean,
): Client {
  let state = initialWireState();
  const store = {
    getState: () => state,
    setState: (
      update: Partial<WireState> | ((current: WireState) => Partial<WireState>),
    ) => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    },
  };
  let saidHello: () => void = () => undefined;
  const greeted = new Promise<void>((resolve) => {
    saidHello = resolve;
  });
  const wire = new Wire({
    open: (events) =>
      fromWebSocket(
        new WebSocket(url, { headers }) as unknown as WebSocketLike,
        events,
      ),
    store,
    ...(compactState === undefined ? {} : { compactState }),
    observer: { hello: saidHello },
  });
  wire.connect();

  function call<Target extends string, Action extends string>(
    target: Target,
    action: Action,
    args?: unknown,
  ): Promise<OperationResultOf<Target, Action>>;
  function call<Given>(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<Given>;
  async function call(
    target: string,
    action: string,
    args?: unknown,
  ): Promise<unknown> {
    const reply = await wire.call(target, action, args);
    return reply;
  }
  return {
    call,
    wire,
    state: () => state,
    greeted,
    close: () => {
      wire.close();
    },
  };
}

/** Wait until `ready` holds, checking often; a test fails instead of hanging. */
export async function until(
  ready: () => boolean,
  what: string,
  ms = 8000,
): Promise<void> {
  const end = Date.now() + ms;
  while (!ready()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 15);
    });
  }
}

/** One section of a target, as the client holds it (`T` is the section's own type). */
export function section<T>(
  client: Client,
  target: string,
  name: string,
): T | undefined {
  return client.state().targets[target]?.sections[name] as T | undefined;
}
