export function createTransportRuntime<T extends Record<string, unknown>>(
  createInstance: () => T,
): T;

export declare const transport: {
  yuki_pair_deadline(now: number, nonce: number, invite: number): number;
  yuki_relay_invite(
    now: number,
    expires: number,
    uses: number,
    cooldown: number,
  ): number;
  yuki_route(fallback: number, attached: number, network: number): number;
  yuki_retry(attempt: number, code: number, jitter: number): number;
  yuki_relay_tick(elapsed: number, interval: number, silent: number): number;
  yuki_relay_control(
    prior: number,
    verified: number,
    expires: number,
    now: number,
    draining: number,
  ): number;
  yuki_relay_admit(
    draining: number,
    online: number,
    active: number,
    waiting: number,
    limit: number,
  ): number;
  yuki_relay_attach(
    now: number,
    expires: number,
    ticket: number,
    supplied: number,
    expected: number,
    current: number,
    open: number,
  ): number;
  yuki_relay_queue(
    open: number,
    buffered: number,
    high: number,
    frames: number,
    bytes: number,
    size: number,
    maxFrames: number,
    maxBytes: number,
    remaining: number,
  ): number;
  yuki_relay_flow(
    paused: number,
    backlog: number,
    low: number,
    high: number,
    elapsed: number,
    drained: number,
    window: number,
    minimum: number,
  ): number;
  yuki_relay_credit(
    left: number,
    elapsed: number,
    limit: number,
    size: number,
  ): number;
};
