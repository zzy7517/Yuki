/** Withdrawal may finish on one lane before another recipient has answered.
 * Keep a withdrawn lane reserved through ordinary delivery if the recall fails. */
interface Recipient {
  lane: string;
  id: string;
  sessionId: string;
}

export class HeldRecalls {
  readonly #pending = new Map<
    string,
    { id: string; retry: Promise<boolean> }
  >();

  pending(lane: string): boolean {
    return this.#pending.has(lane);
  }

  retry(lane: string, id: string): Promise<boolean> | undefined {
    const pending = this.#pending.get(lane);
    return pending?.id === id ? pending.retry : undefined;
  }

  finish(lane: string, id: string): void {
    if (this.#pending.get(lane)?.id === id) this.#pending.delete(lane);
  }

  async recall(
    recipients: Recipient[],
    withdraw: (sessionId: string, id: string) => Promise<boolean>,
    removeTail: () => boolean,
  ): Promise<boolean> {
    if (!recipients.length || recipients.some(({ lane }) => this.pending(lane)))
      return false;
    const attempts = recipients.map((recipient) => ({
      ...recipient,
      withdrawn: false,
      decision: Promise.withResolvers<boolean>(),
    }));
    for (const { lane, id, decision } of attempts)
      this.#pending.set(lane, { id, retry: decision.promise });

    let recalled = false;
    try {
      for (const attempt of attempts) {
        attempt.withdrawn = await withdraw(attempt.sessionId, attempt.id);
        if (!attempt.withdrawn) return false;
      }
      // New messages can arrive during withdrawal.
      recalled = removeTail();
      return recalled;
    } finally {
      for (const { lane, id, withdrawn, decision } of attempts) {
        const retry = withdrawn && !recalled;
        decision.resolve(retry);
        if (!retry) this.finish(lane, id);
      }
    }
  }
}
