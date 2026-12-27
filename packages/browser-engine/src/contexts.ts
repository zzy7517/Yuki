/** Named contexts are retained by each registered tab and by popups during adoption. */
import type { CdpConnection } from "./cdp";
import { BrowserEngineError } from "./errors";
import { readString } from "./json-guards";
import type { BrowserContextSpec } from "./types";

interface IsolatedContextRecord {
  readonly contextKey: string;
  readonly browserContextId: string;
  refCount: number;
}

export class BrowserContexts {
  readonly #isolatedContexts = new Map<string, IsolatedContextRecord>();

  async #createCdpBrowserContext(connection: CdpConnection): Promise<string> {
    const created = await connection.send("Target.createBrowserContext", {
      disposeOnDetach: true,
    });
    const browserContextId = readString(created, "browserContextId");
    if (browserContextId === undefined) {
      throw new BrowserEngineError(
        "CDP_PROTOCOL_ERROR",
        "Target.createBrowserContext did not return browserContextId.",
      );
    }
    return browserContextId;
  }

  async acquire(
    connection: CdpConnection,
    spec: BrowserContextSpec,
  ): Promise<{
    readonly contextKey: string;
    readonly browserContextId: string | undefined;
  }> {
    if (spec === "default") {
      return { contextKey: "default", browserContextId: undefined };
    }
    if (spec === "incognito") {
      const browserContextId = await this.#createCdpBrowserContext(connection);
      const contextKey = `incognito:${browserContextId}`;
      this.#isolatedContexts.set(contextKey, {
        contextKey,
        browserContextId,
        refCount: 1,
      });
      return { contextKey, browserContextId };
    }

    const isolatedName = spec.isolated.trim();
    if (isolatedName.length === 0) {
      throw new BrowserEngineError(
        "ACTION_FAILED",
        "Isolated browser context name must not be empty.",
      );
    }
    const contextKey = `isolated:${isolatedName}`;
    const existing = this.#isolatedContexts.get(contextKey);
    if (existing !== undefined) {
      existing.refCount += 1;
      return {
        contextKey,
        browserContextId: existing.browserContextId,
      };
    }

    const browserContextId = await this.#createCdpBrowserContext(connection);
    this.#isolatedContexts.set(contextKey, {
      contextKey,
      browserContextId,
      refCount: 1,
    });
    return { contextKey, browserContextId };
  }

  retain(contextKey: string): void {
    const record = this.#isolatedContexts.get(contextKey);
    if (record !== undefined) {
      record.refCount++;
    }
  }

  async release(
    connection: CdpConnection | null,
    contextKey: string,
  ): Promise<void> {
    const record = this.#isolatedContexts.get(contextKey);
    if (record === undefined) {
      return;
    }
    record.refCount -= 1;
    if (record.refCount > 0) {
      return;
    }
    this.#isolatedContexts.delete(contextKey);
    if (connection !== null && !connection.isClosed()) {
      try {
        await connection.send("Target.disposeBrowserContext", {
          browserContextId: record.browserContextId,
        });
      } catch {
        // Ignore already-disposed context
      }
    }
  }

  async disposeAll(connection: CdpConnection): Promise<void> {
    const pending = [...this.#isolatedContexts.values()];
    this.#isolatedContexts.clear();
    if (connection.isClosed()) {
      return;
    }
    for (const record of pending) {
      try {
        await connection.send("Target.disposeBrowserContext", {
          browserContextId: record.browserContextId,
        });
      } catch {
        // Chromium may have discarded the context during shutdown.
      }
    }
  }
}
