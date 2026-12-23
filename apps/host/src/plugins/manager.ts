import type { HostTool } from "@botiverse/oar/mcp";
import type {
  HostPlugin,
  HostPluginCapability,
  HostPluginContext,
  HostPluginEvent,
  HostPluginEventListener,
  HostPluginStatus,
  PromptNoteProvider,
  SessionMemoryScope,
  SessionToolBundle,
  SessionToolContext,
  SessionToolProvider,
  SessionToolRegistrationOptions,
} from "./types";

interface RegisteredPlugin {
  readonly plugin: HostPlugin;
  readonly capabilities: ReadonlySet<HostPluginCapability>;
  enabled: boolean;
  disposers: (() => void)[];
}

interface SessionToolRegistration {
  readonly pluginId: string;
  readonly instructions?: string;
}

/**
 * Manages Yuki host plugins with explicit capability checks and automatic resource cleanup.
 * Disabling a plugin runs every disposer it registered before calling `deactivate()`.
 */
export class HostPluginManager {
  readonly #dataDir: string;
  readonly #warn: (line: string) => void;
  readonly #plugins = new Map<string, RegisteredPlugin>();
  readonly #locks = new Map<string, Promise<void>>();
  readonly #sessionToolProviders = new Map<
    SessionToolProvider,
    SessionToolRegistration
  >();
  readonly #promptNoteProviders = new Map<PromptNoteProvider, string>();
  readonly #eventListeners = new Map<HostPluginEventListener, string>();
  readonly #changeListeners = new Set<() => void>();

  constructor(deps: { dataDir: string; warn: (line: string) => void }) {
    this.#dataDir = deps.dataDir;
    this.#warn = deps.warn;
  }

  register(plugin: HostPlugin): void {
    const id = plugin.manifest.id;
    if (this.#plugins.has(id)) {
      throw new Error(`host plugin already registered: ${id}`);
    }
    this.#plugins.set(id, {
      plugin,
      capabilities: new Set(plugin.manifest.capabilities),
      enabled: false,
      disposers: [],
    });
    this.#notifyChange();
  }

  has(id: string): boolean {
    return this.#plugins.has(id);
  }

  isEnabled(id: string): boolean {
    return this.#plugins.get(id)?.enabled === true;
  }

  get(id: string): HostPluginStatus | undefined {
    const entry = this.#plugins.get(id);
    if (!entry) return undefined;
    return this.#statusOf(entry);
  }

  list(): HostPluginStatus[] {
    return [...this.#plugins.values()].map((entry) => this.#statusOf(entry));
  }

  onChange(listener: () => void): () => void {
    this.#changeListeners.add(listener);
    return () => {
      this.#changeListeners.delete(listener);
    };
  }

  async enable(id: string): Promise<void> {
    if (!this.#plugins.has(id)) throw new Error(`unknown host plugin: ${id}`);
    await this.#serialize(id, async () => {
      const entry = this.#plugins.get(id);
      if (!entry) throw new Error(`unknown host plugin: ${id}`);
      if (entry.enabled) return;

      const disposers: (() => void)[] = [];
      const requireCapability = (capability: HostPluginCapability): void => {
        if (!entry.capabilities.has(capability)) {
          throw new Error(
            `plugin ${id} lacks required capability: ${capability}`,
          );
        }
      };

      const ctx: HostPluginContext = {
        dataDir: this.#dataDir,
        hasCapability: (capability) => entry.capabilities.has(capability),
        track: (disposer) => {
          disposers.push(disposer);
        },
        registerSessionTools: (
          provider,
          options?: SessionToolRegistrationOptions,
        ) => {
          requireCapability("mcp:tools");
          this.#sessionToolProviders.set(provider, {
            pluginId: id,
            ...(options?.instructions
              ? { instructions: options.instructions }
              : {}),
          });
          const dispose = (): void => {
            this.#sessionToolProviders.delete(provider);
          };
          disposers.push(dispose);
          return dispose;
        },
        registerPromptNote: (provider) => {
          requireCapability("prompt:note");
          this.#promptNoteProviders.set(provider, id);
          const dispose = (): void => {
            this.#promptNoteProviders.delete(provider);
          };
          disposers.push(dispose);
          return dispose;
        },
        onEvent: (listener) => {
          requireCapability("events:listen");
          this.#eventListeners.set(listener, id);
          const dispose = (): void => {
            this.#eventListeners.delete(listener);
          };
          disposers.push(dispose);
          return dispose;
        },
        warn: (line) => {
          this.#warn(`[plugin:${id}] ${line}`);
        },
      };

      try {
        const result = entry.plugin.activate(ctx);
        if (result instanceof Promise) {
          await result;
        }
        entry.disposers = disposers;
        entry.enabled = true;
        this.#notifyChange();
      } catch (error) {
        this.#runDisposers(id, disposers);
        throw error;
      }
    });
  }

  async disable(id: string): Promise<void> {
    if (!this.#plugins.has(id)) return;
    await this.#serialize(id, async () => {
      const entry = this.#plugins.get(id);
      if (!entry || !entry.enabled) return;
      entry.enabled = false;
      const disposers = entry.disposers;
      entry.disposers = [];
      this.#runDisposers(id, disposers);
      try {
        const result = entry.plugin.deactivate?.();
        if (result instanceof Promise) {
          await result;
        }
      } catch (error) {
        this.#warn(
          `[plugin:${id}] deactivate failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      this.#notifyChange();
    });
  }

  /** Collect tools and matching MCP instructions across all enabled plugins, guarding against name collisions. */
  sessionToolBundle(context: SessionToolContext): SessionToolBundle {
    const tools: HostTool[] = [];
    const seenTools = new Map<string, string>();
    const instructions: string[] = [];
    const seenInstructions = new Set<string>();

    for (const [provider, reg] of [...this.#sessionToolProviders.entries()]) {
      try {
        let addedForProvider = 0;
        for (const tool of provider(context)) {
          const existingOwner = seenTools.get(tool.name);
          if (existingOwner !== undefined) {
            this.#warn(
              `[plugin:${reg.pluginId}] skipped duplicate session tool "${tool.name}" (already registered by ${existingOwner})`,
            );
            continue;
          }
          seenTools.set(tool.name, reg.pluginId);
          tools.push(tool);
          addedForProvider += 1;
        }
        if (
          addedForProvider > 0 &&
          reg.instructions &&
          !seenInstructions.has(reg.instructions)
        ) {
          seenInstructions.add(reg.instructions);
          instructions.push(reg.instructions);
        }
      } catch (error) {
        this.#warn(
          `[plugin:${reg.pluginId}] sessionTools failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    return { tools, instructions };
  }

  sessionTools(context: SessionToolContext): HostTool[] {
    return [...this.sessionToolBundle(context).tools];
  }

  async promptNotes(
    scope: SessionMemoryScope,
    query: string,
  ): Promise<string[]> {
    const notes: string[] = [];
    for (const [provider, id] of [...this.#promptNoteProviders.entries()]) {
      try {
        const note = await provider(scope, query);
        if (note.trim()) notes.push(note.trim());
      } catch (error) {
        this.#warn(
          `[plugin:${id}] promptNotes failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return notes;
  }

  emitEvent(event: HostPluginEvent): void {
    for (const [listener, id] of [...this.#eventListeners.entries()]) {
      try {
        listener(event);
      } catch (error) {
        this.#warn(
          `[plugin:${id}] event ${event.type} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  async stop(): Promise<void> {
    const ids = [...this.#plugins.keys()];
    for (const id of ids) {
      await this.disable(id);
    }
  }

  #statusOf(entry: RegisteredPlugin): HostPluginStatus {
    const { manifest } = entry.plugin;
    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      capabilities: [...manifest.capabilities],
      enabled: entry.enabled,
      toggleable: manifest.toggleable ?? true,
      ...(manifest.managedBy === undefined
        ? {}
        : { managedBy: manifest.managedBy }),
    };
  }

  #notifyChange(): void {
    for (const listener of [...this.#changeListeners]) {
      try {
        listener();
      } catch (error) {
        this.#warn(
          `[plugins] change listener failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  #serialize<T>(id: string, work: () => Promise<T>): Promise<T> {
    const prev = this.#locks.get(id) ?? Promise.resolve();
    const run = prev.then(work, work);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(id, settled);
    void settled.finally(() => {
      if (this.#locks.get(id) === settled) {
        this.#locks.delete(id);
      }
    });
    return run;
  }

  #runDisposers(id: string, disposers: (() => void)[]): void {
    for (let i = disposers.length - 1; i >= 0; i -= 1) {
      const dispose = disposers[i];
      if (!dispose) continue;
      try {
        dispose();
      } catch (error) {
        this.#warn(
          `[plugin:${id}] dispose failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}
