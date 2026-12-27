import { setGlobalProxyFromEnv } from "node:http";

/** How long a marketplace search response is cached before re-fetching. */
export const MARKET_CACHE_MS = 10 * 60_000;

/** How long a single marketplace registry HTTP request may wait. */
export const MARKET_WAIT_MS = 8000;

const PROXY_ENV_NAMES = [
  "HTTPS_PROXY",
  "https_proxy",
  "HTTP_PROXY",
  "http_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

/**
 * Shared TTL + inflight deduplication cache and proxy bootstrap for remote catalogs
 * (MCP Registry & skills.sh). Concurrent lookups for the same key share one upstream request.
 */
export class MarketCache<T> {
  readonly #kept = new Map<string, { at: number; value: T }>();
  readonly #pending = new Map<string, Promise<T>>();
  #proxied = false;

  constructor(
    private readonly deps: {
      tag: string;
      now: () => number;
      warn: (message: string) => void;
      ttlMs?: number;
    },
  ) {}

  /** Configure Node's global `fetch` proxy from environment variables once per catalog instance. */
  ensureProxy(env: NodeJS.ProcessEnv = process.env): void {
    if (this.#proxied) {
      return;
    }
    this.#proxied = true;
    const named = PROXY_ENV_NAMES.some(
      (name) => env[name] !== undefined && env[name] !== "",
    );
    if (!named) {
      return;
    }
    try {
      setGlobalProxyFromEnv();
    } catch (error) {
      this.deps.warn(
        `[${this.deps.tag}] the proxy the environment names could not be used: ${String(error)}`,
      );
    }
  }

  async get(key: string, load: () => Promise<T>): Promise<T> {
    const ttl = this.deps.ttlMs ?? MARKET_CACHE_MS;
    const kept = this.#kept.get(key);
    if (kept !== undefined && this.deps.now() - kept.at < ttl) {
      return kept.value;
    }
    const inflight = this.#pending.get(key);
    if (inflight !== undefined) {
      return inflight;
    }
    const promise = load();
    this.#pending.set(key, promise);
    try {
      const value = await promise;
      this.#kept.set(key, { at: this.deps.now(), value });
      return value;
    } finally {
      this.#pending.delete(key);
    }
  }
}
