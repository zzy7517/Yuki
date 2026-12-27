import type { HostTool } from "@botiverse/oar/mcp";
import type {
  PluginActionContext,
  PluginActionResult,
  PluginActionView,
} from "@yuki/client-contracts";
import type { SlashEntry } from "../conversations/slash";
import type { OpMeta } from "@yuki/host-core/pipe/types";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { Args, Refusal } from "@yuki/host-core/wire";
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
  activation: PluginActivation | undefined;
}

/** Own registrations for exactly one activation. The context can outlive the
 * plugin, so every returned release is idempotent and belongs to this instance. */
class PluginActivation {
  readonly #controller = new AbortController();
  readonly #releases = new Set<() => void>();
  readonly #warn: (message: string) => void;
  #pending: (() => void)[] | undefined = [];

  constructor(warn: (message: string) => void) {
    this.#warn = warn;
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  requireActive(): void {
    if (this.signal.aborted) {
      throw new Refusal(
        "plugin_disabled",
        "This plugin activation is inactive.",
      );
    }
  }

  track(release: () => void): () => void {
    const once = (): void => {
      if (this.#releases.delete(once)) {
        release();
      }
    };
    this.#releases.add(once);
    if (this.signal.aborted) {
      this.#release(once);
    }
    return once;
  }

  /** Publish contributions together after activate() succeeds, including
   * operations that a newly connecting client could otherwise discover. */
  mount(register: () => () => void): () => void {
    this.requireActive();
    let off: (() => void) | undefined = undefined;
    let active = true;
    const start = (): void => {
      if (active) {
        off = register();
      }
    };
    const release = this.track(() => {
      active = false;
      off?.();
    });
    if (this.#pending) {
      this.#pending.push(start);
    } else {
      start();
    }
    return release;
  }

  publish(): void {
    this.requireActive();
    const pending = this.#pending;
    this.#pending = undefined;
    for (const start of pending ?? []) {
      start();
    }
  }

  close(): void {
    this.#controller.abort();
    this.#pending = undefined;
    for (const release of [...this.#releases].toReversed()) {
      this.#release(release);
    }
  }

  #release(release: () => void): void {
    try {
      release();
    } catch (error) {
      this.#warn(
        `dispose failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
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
  #stopping: Promise<void> | undefined;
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
    if (services.wire !== undefined) {
      this.#wire = services.wire;
    }
    if (services.workspace !== undefined) {
      this.#workspace = services.workspace;
    }
    if (services.reviewSession !== undefined) {
      this.#reviewSession = services.reviewSession;
    }
  }

  register(plugin: HostPlugin): void {
    if (this.#stopping) {
      throw new Error("Plugin manager is stopping");
    }
    const id = plugin.manifest.id;
    if (this.#plugins.has(id)) {
      throw new Error(`host plugin already registered: ${id}`);
    }
    this.#plugins.set(id, {
      plugin,
      capabilities: new Set(plugin.manifest.capabilities),
      enabled: false,
      activation: undefined,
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
    if (!entry) {
      return undefined;
    }
    return this.#statusOf(entry);
  }

  list(): HostPluginStatus[] {
    return [...this.#plugins.values()].map((entry) => this.#statusOf(entry));
  }

  /** Declarative actions contributed by all currently enabled plugins. */
  listActions(): PluginActionView[] {
    const out: PluginActionView[] = [];
    for (const entry of this.#actions.values()) {
      if (!this.isEnabled(entry.pluginId)) {
        continue;
      }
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
      if (action.slash === undefined || action.slash === "") {
        continue;
      }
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
    if (this.#actions.get(actionId) !== entry) {
      throw new Refusal(
        "plugin_disabled",
        "The plugin was disabled during the action.",
      );
    }
    return {
      ...result,
      pluginId: result.pluginId ?? entry.pluginId,
      actionId: result.actionId ?? actionId,
    };
  }

  /** Run a host-intercepted plugin slash command (e.g. `/review`). */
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
    if (actionId === undefined || actionId === "") {
      throw new Refusal(
        "unknown_plugin_slash",
        `Plugin command "/${name}" is not enabled.`,
        { command: name },
      );
    }
    return this.invokeAction(actionId, {
      ...context,
      ...(rest !== "" ? { args: rest } : {}),
    });
  }

  /** Emit a lightweight read-only domain event to all subscribed enabled plugins. */
  emitDomainEvent(event: HostPluginDomainEvent): void {
    for (const [listener, pluginId] of [
      ...this.#domainEventListeners.entries(),
    ]) {
      if (!this.isEnabled(pluginId)) {
        continue;
      }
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
    if (this.#stopping) {
      throw new Refusal(
        "plugin_manager_stopped",
        "Plugin manager is stopping.",
      );
    }
    const entry = this.#plugins.get(id);
    if (!entry) {
      throw new Error(`unknown host plugin: ${id}`);
    }
    await this.#serialize(id, async () => {
      if (entry.enabled) {
        return;
      }
      const activation = new PluginActivation((line) => {
        this.#warn(`[plugin:${id}] ${line}`);
      });
      const ctx = this.#context(entry, activation);
      try {
        const result = entry.plugin.activate(ctx);
        if (result instanceof Promise) {
          await result;
        }
        activation.publish();
        entry.activation = activation;
        entry.enabled = true;
        this.#notifyChange();
      } catch (error) {
        activation.close();
        throw error;
      }
    });
  }

  async disable(id: string): Promise<void> {
    const entry = this.#plugins.get(id);
    if (!entry) {
      return;
    }
    await this.#serialize(id, async () => {
      if (!entry.enabled) {
        return;
      }
      entry.enabled = false;
      const activation = entry.activation;
      entry.activation = undefined;
      activation?.close();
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

  #context(
    entry: RegisteredPlugin,
    activation: PluginActivation,
  ): HostPluginContext {
    const id = entry.plugin.manifest.id;
    const requireCapability = (capability: HostPluginCapability): void => {
      activation.requireActive();
      if (!entry.capabilities.has(capability)) {
        throw new Error(
          `plugin ${id} lacks required capability: ${capability}`,
        );
      }
    };
    return {
      dataDir: this.#dataDir,
      signal: activation.signal,
      hasCapability: (capability) => entry.capabilities.has(capability),
      track: (disposer) => {
        activation.track(disposer);
      },
      registerSessionTools: (provider, options) => {
        requireCapability("mcp:tools");
        return activation.mount(() =>
          this.#registerTools(id, activation, provider, options),
        );
      },
      registerPromptNote: (provider) => {
        requireCapability("prompt:note");
        return activation.mount(() => {
          const scoped: PromptNoteProvider = async (...args) => {
            activation.requireActive();
            const note = await provider(...args);
            return activation.signal.aborted ? "" : note;
          };
          this.#promptNoteProviders.set(scoped, id);
          return () => {
            this.#promptNoteProviders.delete(scoped);
          };
        });
      },
      registerWireOp: (target, action, handler, meta = {}) => {
        requireCapability("wire:ops");
        return activation.mount(() =>
          this.#registerWire(id, activation, target, action, handler, meta),
        );
      },
      registerAction: (registration) => {
        requireCapability("ui:actions");
        return activation.mount(() => this.#registerAction(id, registration));
      },
      onDomainEvent: (listener) => {
        requireCapability("events:read");
        return activation.mount(() => {
          const scoped: DomainEventListener = (event) => {
            if (!activation.signal.aborted) {
              listener(event);
            }
          };
          this.#domainEventListeners.set(scoped, id);
          return () => {
            this.#domainEventListeners.delete(scoped);
          };
        });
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
  }

  #registerTools(
    id: string,
    activation: PluginActivation,
    provider: SessionToolProvider,
    options?: SessionToolRegistrationOptions,
  ): () => void {
    const scoped: SessionToolProvider = (context) => {
      const tools: HostTool[] = [];
      for (const tool of provider(context)) {
        tools.push({
          ...tool,
          handler: (input, call): ReturnType<HostTool["handler"]> => {
            if (activation.signal.aborted) {
              return {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "This plugin is disabled for the current session.",
                  },
                ],
              };
            }
            return tool.handler(input, call);
          },
        });
      }
      return tools;
    };
    this.#sessionToolProviders.set(scoped, {
      pluginId: id,
      ...(options?.instructions !== undefined && options.instructions !== ""
        ? { instructions: options.instructions }
        : {}),
    });
    return () => {
      this.#sessionToolProviders.delete(scoped);
    };
  }

  #registerWire(
    id: string,
    activation: PluginActivation,
    target: string,
    action: string,
    handler: PluginWireOpHandler,
    meta: OpMeta,
  ): () => void {
    const wire = this.#wire;
    if (!wire) {
      this.#warn(
        `[plugin:${id}] registerWireOp(${target}.${action}) skipped: no wire attached`,
      );
      return () => {};
    }
    let active = true;
    const subscriptions = new Set<() => void>();
    const off = wire.handle(
      target,
      action,
      async (call, { socketId, reply }) => {
        activation.requireActive();
        const result = await handler(
          new Args(call),
          socketId === undefined
            ? undefined
            : {
                id: socketId,
                emit(name, data): void {
                  if (active) {
                    reply({ type: "event", target, name, data });
                  }
                },
                onDrop(listener): () => void {
                  if (!active) {
                    return () => {};
                  }
                  const detach = wire.onSocketDrop((dropped) => {
                    if (dropped !== socketId) {
                      return;
                    }
                    release();
                    listener();
                  });
                  function release(): void {
                    if (subscriptions.delete(release)) {
                      detach();
                    }
                  }
                  subscriptions.add(release);
                  return release;
                },
              },
        );
        activation.requireActive();
        return { result };
      },
      meta,
    );
    return () => {
      if (!active) {
        return;
      }
      active = false;
      off();
      for (const release of subscriptions) {
        release();
      }
    };
  }

  #registerAction(
    id: string,
    registration: PluginActionRegistration,
  ): () => void {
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
      throw new Error(`duplicate plugin slash command: /${normalizedSlash}`);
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
    return () => {
      this.#actions.delete(cleaned.id);
      if (
        normalizedSlash !== undefined &&
        this.#slashToActionId.get(normalizedSlash) === cleaned.id
      ) {
        this.#slashToActionId.delete(normalizedSlash);
      }
    };
  }

  /** Collect tools and matching MCP instructions across all enabled plugins, guarding against name collisions. */
  sessionToolBundle(context: SessionToolContext): SessionToolBundle {
    const tools: HostTool[] = [];
    const seenTools = new Map<string, string>();
    const instructions: string[] = [];
    const seenInstructions = new Set<string>();

    for (const [provider, reg] of [...this.#sessionToolProviders.entries()]) {
      if (!this.isEnabled(reg.pluginId)) {
        continue;
      }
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
          reg.instructions !== undefined &&
          reg.instructions !== "" &&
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
      if (!this.isEnabled(id)) {
        continue;
      }
      try {
        const note = await provider(scope, query);
        if (note.trim()) {
          notes.push(note.trim());
        }
      } catch (error) {
        this.#warn(
          `[plugin:${id}] promptNotes failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return notes;
  }

  async stop(): Promise<void> {
    if (!this.#stopping) {
      // Reserve the shared stop before deactivation callbacks can reenter.
      const stopped = Promise.withResolvers<void>();
      this.#stopping = stopped.promise;
      stopped.resolve(this.#disableAll());
    }
    await this.#stopping;
  }

  async #disableAll(): Promise<void> {
    const releases: Promise<void>[] = [];
    for (const id of this.#plugins.keys()) {
      releases.push(this.disable(id));
    }
    await Promise.all(releases);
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

  async #serialize<T>(id: string, work: () => Promise<T>): Promise<T> {
    const prev = this.#locks.get(id);
    // Reserve before activation. A synchronous callback may itself request
    // another transition, but a synchronous plugin remains visible at once.
    const lock = Promise.withResolvers<void>();
    this.#locks.set(id, lock.promise);
    try {
      if (prev) {
        await prev;
      }
      return await work();
    } finally {
      if (this.#locks.get(id) === lock.promise) {
        this.#locks.delete(id);
      }
      lock.resolve();
    }
  }
}
