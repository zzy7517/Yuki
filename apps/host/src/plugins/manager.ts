import type { HostTool } from "@botiverse/oar/mcp";
import type {
  HostPlugin,
  HostPluginCapability,
  HostPluginContext,
  HostPluginStatus,
  PromptNoteProvider,
  SessionMemoryScope,
  SessionToolContext,
  SessionToolProvider,
} from "./types";

interface RegisteredPlugin {
  readonly plugin: HostPlugin;
  readonly capabilities: ReadonlySet<HostPluginCapability>;
  enabled: boolean;
  disposers: (() => void)[];
}

/**
 * Manages Yuki host plugins with explicit capability checks and automatic resource cleanup.
 * Disabling a plugin runs every disposer it registered before calling `deactivate()`.
 */
export class HostPluginManager {
  readonly #dataDir: string;
  readonly #warn: (line: string) => void;
  readonly #plugins = new Map<string, RegisteredPlugin>();
  readonly #sessionToolProviders = new Set<SessionToolProvider>();
  readonly #promptNoteProviders = new Set<PromptNoteProvider>();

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
  }

  has(id: string): boolean {
    return this.#plugins.has(id);
  }

  isEnabled(id: string): boolean {
    return this.#plugins.get(id)?.enabled === true;
  }

  list(): HostPluginStatus[] {
    return [...this.#plugins.values()].map(({ plugin, enabled }) => ({
      id: plugin.manifest.id,
      name: plugin.manifest.name,
      version: plugin.manifest.version,
      description: plugin.manifest.description,
      capabilities: [...plugin.manifest.capabilities],
      enabled,
    }));
  }

  async enable(id: string): Promise<void> {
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
      registerSessionTools: (provider) => {
        requireCapability("mcp:tools");
        this.#sessionToolProviders.add(provider);
        const dispose = (): void => {
          this.#sessionToolProviders.delete(provider);
        };
        disposers.push(dispose);
        return dispose;
      },
      registerPromptNote: (provider) => {
        requireCapability("prompt:note");
        this.#promptNoteProviders.add(provider);
        const dispose = (): void => {
          this.#promptNoteProviders.delete(provider);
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
    } catch (error) {
      this.#runDisposers(id, disposers);
      throw error;
    }
  }

  async disable(id: string): Promise<void> {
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
  }

  sessionTools(context: SessionToolContext): HostTool[] {
    const out: HostTool[] = [];
    for (const provider of this.#sessionToolProviders) {
      for (const tool of provider(context)) {
        out.push(tool);
      }
    }
    return out;
  }

  async promptNotes(
    scope: SessionMemoryScope,
    query: string,
  ): Promise<string[]> {
    const notes: string[] = [];
    for (const provider of this.#promptNoteProviders) {
      const note = await provider(scope, query);
      if (note.trim()) notes.push(note.trim());
    }
    return notes;
  }

  async stop(): Promise<void> {
    const ids = [...this.#plugins.keys()];
    for (const id of ids) {
      await this.disable(id);
    }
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
