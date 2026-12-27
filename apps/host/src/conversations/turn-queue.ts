/** Each agent takes turns independently within a conversation or project. */
export class TurnQueue {
  readonly #tails = new Map<string, Map<string, Promise<void>>>();

  constructor(
    private readonly onSettled?: (scopeId: string, agentId: string) => void,
  ) {}

  run<T>(scopeId: string, agentId: string, work: () => Promise<T>): Promise<T> {
    let agents = this.#tails.get(scopeId);
    if (!agents) {
      agents = new Map();
      this.#tails.set(scopeId, agents);
    }

    // The caller observes failure. The next turn only waits for completion.
    const result = (agents.get(agentId) ?? Promise.resolve()).then(work);
    const tail = result.then(
      () => {},
      () => {},
    );
    agents.set(agentId, tail);
    void tail.then(() => {
      if (agents.get(agentId) !== tail) {
        return;
      }
      agents.delete(agentId);
      if (agents.size === 0) {
        this.#tails.delete(scopeId);
      }
      this.onSettled?.(scopeId, agentId);
    });
    return result;
  }

  has(scopeId: string, agentId?: string): boolean {
    const agents = this.#tails.get(scopeId);
    return (
      agents !== undefined && (agentId === undefined || agents.has(agentId))
    );
  }

  tail(scopeId: string, agentId: string): Promise<void> {
    return this.#tails.get(scopeId)?.get(agentId) ?? Promise.resolve();
  }

  /** Snapshot the current tails. A turn enqueued later can make the scope busy again. */
  drain(scopeId?: string): Promise<void[]> {
    const tails =
      scopeId === undefined
        ? [...this.#tails.values()].flatMap((agents) => [...agents.values()])
        : (this.#tails.get(scopeId)?.values() ?? []);
    return Promise.all(tails);
  }
}
