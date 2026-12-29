import type {
  PluginActionContext,
  PluginActionResult,
  PluginActionSlotId,
} from "@yuki/client-contracts";
import { Refusal } from "@yuki/host-core/wire";
import {
  BloodPluginHost,
  type BloodPluginHostOptions,
  type BloodPluginInvokeOutcome,
  type BloodPluginSpec,
  type BloodPluginSubscription,
  type BloodPluginToken,
} from "./blood-plugin-host";
import { CODE_REVIEW_PLUGIN_ID, CodeReviewPlugin } from "./code-review";
import { GENERATIVE_UI_PLUGIN_ID, GenerativeUiPlugin } from "./generative-ui";
import type { HostPluginManager } from "./manager";
import { marketWatchPlugin } from "./market-watch";
import type {
  HostPlugin,
  HostPluginCapability,
  HostPluginContext,
  HostPluginManifest,
} from "./types";

/** Default enablement map for top-level built-in host plugins. */
export const BUILTIN_PLUGIN_DEFAULTS: Readonly<Record<string, boolean>> = {
  [GENERATIVE_UI_PLUGIN_ID]: true,
  [CODE_REVIEW_PLUGIN_ID]: true,
  [marketWatchPlugin.manifest.id]: false,
};

/** Register all top-level built-in host plugins on the shared manager. */
export function registerBuiltinPlugins(plugins: HostPluginManager): void {
  plugins.register(new GenerativeUiPlugin());
  plugins.register(new CodeReviewPlugin());
  plugins.register(marketWatchPlugin);
}

export interface IsolatedPluginActionSpec {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly slots: readonly PluginActionSlotId[];
  readonly slash?: string | undefined;
  /** Worker action name passed to `BloodPluginHost.invoke(token, actionName, payload)`. */
  readonly actionName?: string | undefined;
}

export interface IsolatedHostPluginSpec extends BloodPluginSpec {
  readonly description?: string | undefined;
  readonly capabilities?: readonly HostPluginCapability[] | undefined;
  readonly toggleable?: boolean | undefined;
  readonly subscriptions?: readonly BloodPluginSubscription[] | undefined;
  readonly actions?: readonly IsolatedPluginActionSpec[] | undefined;
  /** Automatically reap the isolated worker process when 0 isolated plugins remain active (default true). */
  readonly stopWorkerWhenIdle?: boolean | undefined;
}

export interface IsolatedHostPlugin extends HostPlugin {
  readonly currentToken: BloodPluginToken | null;
  invoke(
    action: string,
    payload: string,
    timeoutMs?: number,
  ): Promise<BloodPluginInvokeOutcome>;
  invokeWithToken(
    token: BloodPluginToken,
    action: string,
    payload: string,
    timeoutMs?: number,
  ): Promise<BloodPluginInvokeOutcome>;
  reinstall(nextSpec: IsolatedHostPluginSpec): Promise<number>;
}

export interface BloodPluginBridge {
  readonly host: BloodPluginHost;
  readonly pid: number | null;
  register(spec: IsolatedHostPluginSpec): IsolatedHostPlugin;
  get(pluginId: string): IsolatedHostPlugin | undefined;
  invoke(
    pluginId: string,
    action: string,
    payload: string,
    timeoutMs?: number,
  ): Promise<BloodPluginInvokeOutcome>;
  reinstall(nextSpec: IsolatedHostPluginSpec): Promise<number>;
  stop(): Promise<void>;
}

function buildIsolatedManifest(
  spec: IsolatedHostPluginSpec,
): HostPluginManifest {
  const capabilities: HostPluginCapability[] =
    spec.capabilities !== undefined
      ? [...spec.capabilities]
      : ["ui:actions", "events:read"];
  return {
    id: spec.pluginId,
    name: spec.name,
    version: spec.version,
    description: spec.description ?? `Isolated JS plugin (${spec.name})`,
    capabilities,
    ...(spec.toggleable === undefined ? {} : { toggleable: spec.toggleable }),
  };
}

/**
 * Create an isolated `HostPlugin` adapter backed by an out-of-process, on-demand `BloodPluginHost`.
 *
 * - Registering with `HostPluginManager` NEVER spawns the worker (`host.pid === null`).
 * - `activate()` lazily spawns the worker, mints a strictly monotonic generation token
 *   (PM 144 / PM 149), registers declared subscriptions & actions, and binds abort cleanup.
 * - `deactivate()` tears down all subscriptions (0 residual) and reaps an idle worker so
 *   `HostPluginManager.stop()` leaves 0 zombie processes.
 * - Exceptions or `SIGKILL` inside the worker return structured `faulted` outcomes and
 *   NEVER crash the Host or interrupt active Blood sessions.
 */
export function createIsolatedHostPlugin(
  host: BloodPluginHost,
  initialSpec: IsolatedHostPluginSpec,
  manager?: HostPluginManager,
): IsolatedHostPlugin {
  let spec: IsolatedHostPluginSpec = { ...initialSpec };
  let token: BloodPluginToken | null = null;
  let manifest = buildIsolatedManifest(spec);

  if (!host.isRegistered(spec.pluginId)) {
    host.register(spec);
  }

  return {
    get manifest(): HostPluginManifest {
      return manifest;
    },
    get currentToken(): BloodPluginToken | null {
      return token;
    },
    async activate(ctx: HostPluginContext): Promise<void> {
      const isAborted = (): boolean => ctx.signal.aborted;
      const rollbackActivation = async (): Promise<void> => {
        token = null;
        await host.disable(spec.pluginId).catch(() => null);
        if (spec.stopWorkerWhenIdle !== false) {
          await host.stopWorkerIfIdle().catch(() => null);
        }
      };
      if (!host.isRegistered(spec.pluginId)) {
        host.register(spec);
      }
      try {
        const nextToken = await host.activate(spec.pluginId);
        if (isAborted()) {
          throw new Refusal(
            "plugin_disabled",
            "Plugin activation aborted before completion.",
          );
        }
        token = nextToken;
        ctx.track(() => {
          if (token !== null && token.generation === nextToken.generation) {
            token = null;
          }
        });

        for (const sub of spec.subscriptions ?? []) {
          await host.subscribe(nextToken, sub);
          if (isAborted()) {
            throw new Refusal(
              "plugin_disabled",
              "Plugin activation aborted during subscribe.",
            );
          }
        }

        if (
          spec.actions !== undefined &&
          spec.actions.length > 0 &&
          ctx.hasCapability("ui:actions")
        ) {
          const activePluginId = spec.pluginId;
          for (const actionSpec of spec.actions) {
            ctx.registerAction({
              id: actionSpec.id,
              label: actionSpec.label,
              ...(actionSpec.description === undefined
                ? {}
                : { description: actionSpec.description }),
              slots: actionSpec.slots,
              ...(actionSpec.slash === undefined
                ? {}
                : { slash: actionSpec.slash }),
              run: async (
                context: PluginActionContext,
              ): Promise<PluginActionResult> => {
                const payload =
                  typeof context.args === "string"
                    ? context.args
                    : JSON.stringify(context);
                const outcome = await host.invoke(
                  nextToken,
                  actionSpec.actionName ?? actionSpec.id,
                  payload,
                );
                if (outcome.status === "rejected_stale") {
                  throw new Refusal("plugin_disabled", outcome.reason);
                }
                if (outcome.status === "faulted") {
                  ctx.warn(
                    `isolated plugin fault (${actionSpec.id}): ${outcome.error}`,
                  );
                  return {
                    ok: false,
                    kind: "notice",
                    pluginId: activePluginId,
                    actionId: actionSpec.id,
                    summary: outcome.error,
                  };
                }
                return {
                  ok: true,
                  kind: "notice",
                  pluginId: activePluginId,
                  actionId: actionSpec.id,
                  summary: outcome.output,
                };
              },
            });
          }
        }
      } catch (error) {
        await rollbackActivation();
        throw error;
      }
    },
    async deactivate(): Promise<void> {
      token = null;
      await host.disable(spec.pluginId);
      if (spec.stopWorkerWhenIdle !== false) {
        await host.stopWorkerIfIdle();
      }
    },
    async invoke(
      action: string,
      payload: string,
      timeoutMs?: number,
    ): Promise<BloodPluginInvokeOutcome> {
      if (token === null) {
        return {
          status: "rejected_stale",
          reason: `plugin_disabled: ${spec.pluginId} is not active`,
        };
      }
      const outcome = await host.invoke(token, action, payload, timeoutMs);
      return outcome;
    },
    async invokeWithToken(
      explicitToken: BloodPluginToken,
      action: string,
      payload: string,
      timeoutMs?: number,
    ): Promise<BloodPluginInvokeOutcome> {
      const outcome = await host.invoke(
        explicitToken,
        action,
        payload,
        timeoutMs,
      );
      return outcome;
    },
    async reinstall(nextSpec: IsolatedHostPluginSpec): Promise<number> {
      if (nextSpec.pluginId !== spec.pluginId) {
        throw new Error(
          `reinstall pluginId mismatch: expected ${spec.pluginId}, got ${nextSpec.pluginId}`,
        );
      }
      if (manager !== undefined && manager.isEnabled(spec.pluginId)) {
        await manager.disable(spec.pluginId);
      } else {
        token = null;
      }
      const removed = await host.uninstall(spec.pluginId);
      spec = { ...nextSpec };
      manifest = buildIsolatedManifest(nextSpec);
      host.register(spec);
      return removed;
    },
  };
}

/**
 * Attach an on-demand `BloodPluginHost` bridge to a production `HostPluginManager`
 * so isolated/external JS plugins run out-of-process with lazy startup, monotonic
 * generation tokens, crash isolation, and 0-zombie teardown.
 */
export function attachBloodPluginHost(
  manager: HostPluginManager,
  options: BloodPluginHostOptions = {},
): BloodPluginBridge {
  const host = new BloodPluginHost(options);
  const plugins = new Map<string, IsolatedHostPlugin>();

  return {
    get host(): BloodPluginHost {
      return host;
    },
    get pid(): number | null {
      return host.pid;
    },
    register(spec: IsolatedHostPluginSpec): IsolatedHostPlugin {
      const adapter = createIsolatedHostPlugin(host, spec, manager);
      manager.register(adapter);
      plugins.set(spec.pluginId, adapter);
      return adapter;
    },
    get(pluginId: string): IsolatedHostPlugin | undefined {
      return plugins.get(pluginId);
    },
    async invoke(
      pluginId: string,
      action: string,
      payload: string,
      timeoutMs?: number,
    ): Promise<BloodPluginInvokeOutcome> {
      const plugin = plugins.get(pluginId);
      if (!plugin) {
        return {
          status: "rejected_stale",
          reason: `plugin_not_found: ${pluginId}`,
        };
      }
      const outcome = await plugin.invoke(action, payload, timeoutMs);
      return outcome;
    },
    async reinstall(nextSpec: IsolatedHostPluginSpec): Promise<number> {
      const plugin = plugins.get(nextSpec.pluginId);
      if (!plugin) {
        throw new Error(`unknown isolated plugin: ${nextSpec.pluginId}`);
      }
      const removed = await plugin.reinstall(nextSpec);
      return removed;
    },
    async stop(): Promise<void> {
      try {
        for (const id of plugins.keys()) {
          await manager.disable(id);
        }
      } finally {
        await host.stop();
      }
    },
  };
}

export {
  BloodPluginHost,
  PLUGIN_HOST_MAX_LINE_BYTES,
  PLUGIN_HOST_STDERR_CAP_BYTES,
} from "./blood-plugin-host";
export type {
  BloodPluginBehavior,
  BloodPluginHostOptions,
  BloodPluginInvokeOutcome,
  BloodPluginSpec,
  BloodPluginSubscription,
  BloodPluginToken,
} from "./blood-plugin-host";
export {
  CODE_REVIEW_ACTION_ID,
  CODE_REVIEW_MANIFEST,
  CODE_REVIEW_PLUGIN_ID,
  CodeReviewPlugin,
  CodeReviewStore,
} from "./code-review";
export {
  GENERATIVE_UI_MANIFEST,
  GENERATIVE_UI_PLUGIN_ID,
  GENERATIVE_UI_TOOL_INSTRUCTIONS,
  GenerativeUiPlugin,
  MAX_WIDGET_CODE_CHARS,
  WIDGET_GUIDE_TOPICS,
  buildGenerativeUiTools,
  widgetGuideFor,
} from "./generative-ui";
export type { WidgetGuideTopic } from "./generative-ui";
export { HostPluginManager } from "./manager";
export type { HostPluginServices } from "./manager";
export {
  createPluginReviewSessionService,
  createPluginWorkspaceService,
} from "./services";
export { registerPluginsWire } from "./wire";
export type { PluginsWireDeps } from "./wire";
export type {
  DomainEventListener,
  HostPlugin,
  HostPluginCapability,
  HostPluginContext,
  HostPluginDomainEvent,
  HostPluginManifest,
  HostPluginStatus,
  PluginActionRegistration,
  PluginActionView,
  PluginProjectDoc,
  PluginReviewSessionResult,
  PluginReviewSessionService,
  PluginWireOpHandler,
  PluginWorkspaceService,
  PluginWorkspaceSnapshot,
  PromptNoteProvider,
  SessionConversationId,
  SessionMemoryScope,
  SessionToolBundle,
  SessionToolContext,
  SessionToolProvider,
  SessionToolRegistrationOptions,
} from "./types";
