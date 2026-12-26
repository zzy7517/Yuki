import type { HostTool } from "@botiverse/oar/mcp";
import type {
  PluginActionContext,
  PluginActionResult,
  PluginActionView,
} from "@yuki/client-contracts";
import type { SlashEntry } from "../conversations/slash";
import type { OpMeta } from "../pipe/types";
import type { Wire } from "../pipe/wire-service";
import { Args, Refusal } from "../wire";
import type {
  DomainEventListener,
  HostPlugin,
  HostPluginCapability,
  HostPluginContext,
  HostPluginDomainEvent,
  HostPluginStatus,
  PluginActionRegistration,
  PluginReviewSessionService,
  PluginWireOpHandler,
  PluginWorkspaceService,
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

interface RegisteredAction {
  readonly pluginId: string;
  readonly registration: PluginActionRegistration;
}

export interface HostPluginServices {
  wire?: Wire;
  workspace?: PluginWorkspaceService;
  reviewSession?: PluginReviewSessionService;
}

const DEFAULT_REVIEW_SESSION: PluginReviewSessionService = {
  runReadOnly: async () => ({
    available: false,
    reviewerLabel: "Static analyzer",
    reviewerModel: null,
    reason: "No independent review session service configured.",
  }),
};

/**
 * Manages Yuki host plugins with explicit capability checks and automatic resource cleanup.
 * Disabling a plugin runs every disposer it registered before calling `deactivate()`.
 */
export class HostPluginManager {
  readonly #dataDir: string;
  readonly #warn: (line: string) => void;
  #wire: Wire | undefined;
  #workspace: PluginWorkspaceService | undefined;
  #reviewSession: PluginReviewSessionService | undefined;
  readonly #plugins = new Map<string, RegisteredPlugin>();
  readonly #locks = new Map<string, Promise<void>>();
  readonly #sessionToolProviders = new Map<
    SessionToolProvider,
    SessionToolRegistration
  >();
  readonly #promptNoteProviders = new Map<PromptNoteProvider, string>();
  readonly #actions = new Map<string, RegisteredAction>();
  readonly #slashToActionId = new Map<string, string>();
  readonly #domainEventListeners = new Map<DomainEventListener, string>();
  readonly #changeListeners = new Set<() => void>();

  constructor(deps: {
    dataDir: string;
    warn: (line: string) => void;
    wire?: Wire;
    workspace?: PluginWorkspaceService;
    reviewSession?: PluginReviewSessionService;
  }) {
    this.#dataDir = deps.dataDir;
    this.#warn = deps.warn;
    this.#wire = deps.wire;
    this.#workspace = deps.workspace;
    this.#reviewSession = deps.reviewSession;
  }

  /** Attach top-level host services once product dependencies are constructed. */
  attachServices(services: HostPluginServices): void {
    if (services.wire !== undefined) this.#wire = services.wire;
    if (services.workspace !== undefined) this.#workspace = services.workspace;
    if (services.reviewSession !== undefined)
      this.#reviewSession = services.reviewSession;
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

  /** Declarative actions contributed by all currently enabled plugins. */
  listActions(): PluginActionView[] {
    const out: PluginActionView[] = [];
    for (const entry of this.#actions.values()) {
      if (!this.isEnabled(entry.pluginId)) continue;
      const { registration, pluginId } = entry;
      out.push({
        id: registration.id,
        pluginId,
        label: registration.label,
        ...(registration.labelKey === undefined
          ? {}
          : { labelKey: registration.labelKey }),
        ...(registration.description === undefined
          ? {}
          : { description: registration.description }),
        ...(registration.icon === undefined ? {} : { icon: registration.icon }),
        slots: [...registration.slots],
        ...(registration.slash === undefined
          ? {}
          : { slash: registration.slash }),
        ...(registration.slashHint === undefined
          ? {}
          : { slashHint: registration.slashHint }),
        ...(registration.palette === undefined
          ? {}
          : { palette: registration.palette }),
        ...(registration.compact === undefined
          ? {}
          : { compact: registration.compact }),
        ...(registration.scopes === undefined
          ? {}
          : { scopes: [...registration.scopes] }),
      });
    }
    return out;
  }

  /** Active host-intercepted slash command names (lowercased, without leading `/`). */
  slashNames(): ReadonlySet<string> {
    const names = new Set<string>();
    for (const [slash, actionId] of this.#slashToActionId.entries()) {
      const action = this.#actions.get(actionId);
      if (action && this.isEnabled(action.pluginId)) {
        names.add(slash);
      }
    }
    return names;
  }

  /** Slash catalog entries exposed in chat composer autocomplete for enabled plugins. */
  slashCommands(): SlashEntry[] {
    const entries: SlashEntry[] = [];
    for (const action of this.listActions()) {
      if (!action.slash) continue;
      entries.push({
        name: action.slash,
        ...(action.description === undefined
          ? { description: action.label }
          : { description: action.description }),
        ...(action.slashHint === undefined
          ? {}
          : { argumentHint: action.slashHint }),
      });
    }
    return entries;
  }

  /** Invoke a registered declarative plugin action by id. */
  async invokeAction(
    actionId: string,
    context: PluginActionContext = {},
  ): Promise<PluginActionResult> {
    const entry = this.#actions.get(actionId);
    if (!entry || !this.isEnabled(entry.pluginId)) {
      throw new Refusal(
        "plugin_action_unavailable",
        `Plugin action "${actionId}" is not available.`,
        { actionId },
      );
    }
    const result = await entry.registration.run(context);
    return {
      ...result,
      pluginId: result.pluginId ?? entry.pluginId,
      actionId: result.actionId ?? actionId,
    };
  }

  /** Run a host-intercepted plugin slash command (e.g. `/review`, `/explain`, `/triage`). */
  async runSlash(
    command: string,
    context: PluginActionContext = {},
  ): Promise<PluginActionResult> {
    const trimmed = command.trim();
    const match = /^\/?([A-Za-z0-9_.:-]+)(?:\s+([\s\S]*))?$/u.exec(trimmed);
    if (!match) {
      throw new Refusal("invalid_slash", "Enter a valid plugin slash command.");
    }
    const name = match[1]!.toLowerCase();
    const rest = match[2]?.trim() ?? "";
    const actionId = this.#slashToActionId.get(name);
    if (!actionId) {
      throw new Refusal(
        "unknown_plugin_slash",
        `Plugin command "/${name}" is not enabled.`,
        { command: name },
      );
    }
    return await this.invokeAction(actionId, {
      ...context,
      ...(rest !== "" ? { args: rest } : {}),
    });
  }

  /** Emit a lightweight read-only domain event to all subscribed enabled plugins. */
  emitDomainEvent(event: HostPluginDomainEvent): void {
    for (const [listener, pluginId] of [
      ...this.#domainEventListeners.entries(),
    ]) {
      if (!this.isEnabled(pluginId)) continue;
      try {
        listener(event);
      } catch (error) {
        this.#warn(
          `[plugin:${pluginId}] domain event listener failed (${event.kind}): ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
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
        registerWireOp: (
          target: string,
          action: string,
          handler: PluginWireOpHandler,
          meta: OpMeta = {},
        ) => {
          requireCapability("wire:ops");
          const wire = this.#wire;
          if (!wire) {
            this.#warn(
              `[plugin:${id}] registerWireOp(${target}.${action}) skipped: no wire attached`,
            );
            return () => undefined;
          }
          let active = true;
          const subscriptions = new Set<() => void>();
          const off = wire.handle(
            target,
            action,
            async (call, { socketId, reply }) => ({
              result: await handler(
                new Args(call),
                socketId === undefined
                  ? undefined
                  : {
                      id: socketId,
                      emit(name, data) {
                        if (active)
                          reply({ type: "event", target, name, data });
                      },
                      onDrop(listener) {
                        if (!active) return () => undefined;
                        const detach = wire.onSocketDrop((id) => {
                          if (id !== socketId) return;
                          release();
                          listener();
                        });
                        function release() {
                          if (subscriptions.delete(release)) detach();
                        }
                        subscriptions.add(release);
                        return release;
                      },
                    },
              ),
            }),
            meta,
          );
          const dispose = () => {
            if (!active) return;
            active = false;
            off();
            for (const release of subscriptions) release();
          };
          disposers.push(dispose);
          return dispose;
        },
        registerAction: (registration: PluginActionRegistration) => {
          requireCapability("ui:actions");
          if (this.#actions.has(registration.id)) {
            throw new Error(`duplicate plugin action id: ${registration.id}`);
          }
          const normalizedSlash = registration.slash
            ?.trim()
            .replace(/^\/+/u, "")
            .toLowerCase();
          if (
            normalizedSlash !== undefined &&
            normalizedSlash !== "" &&
            this.#slashToActionId.has(normalizedSlash)
          ) {
            throw new Error(
              `duplicate plugin slash command: /${normalizedSlash}`,
            );
          }
          const cleaned: PluginActionRegistration = {
            ...registration,
            ...(normalizedSlash === undefined || normalizedSlash === ""
              ? {}
              : { slash: normalizedSlash }),
          };
          this.#actions.set(cleaned.id, {
            pluginId: id,
            registration: cleaned,
          });
          if (normalizedSlash !== undefined && normalizedSlash !== "") {
            this.#slashToActionId.set(normalizedSlash, cleaned.id);
          }
          const dispose = (): void => {
            this.#actions.delete(cleaned.id);
            if (
              normalizedSlash !== undefined &&
              this.#slashToActionId.get(normalizedSlash) === cleaned.id
            ) {
              this.#slashToActionId.delete(normalizedSlash);
            }
          };
          disposers.push(dispose);
          return dispose;
        },
        onDomainEvent: (listener: DomainEventListener) => {
          requireCapability("events:read");
          this.#domainEventListeners.set(listener, id);
          const dispose = (): void => {
            this.#domainEventListeners.delete(listener);
          };
          disposers.push(dispose);
          return dispose;
        },
        readWorkspace: () => {
          requireCapability("workspace:read");
          if (!this.#workspace) {
            throw new Refusal(
              "workspace_unavailable",
              "Read-only workspace service is unavailable on this host.",
            );
          }
          return this.#workspace;
        },
        reviewSession: () => {
          requireCapability("review:session");
          return this.#reviewSession ?? DEFAULT_REVIEW_SESSION;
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
      if (!this.isEnabled(reg.pluginId)) continue;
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
      if (!this.isEnabled(id)) continue;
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
    const prev = this.#locks.get(id);
    // Start synchronously up to the first `await` when idle so synchronous plugins
    // (e.g. built-ins at host startup) are active immediately without a microtask race.
    const run = prev === undefined ? work() : prev.then(work, work);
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
