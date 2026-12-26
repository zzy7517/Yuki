import { CODE_REVIEW_PLUGIN_ID, CodeReviewPlugin } from "./code-review";
import { DIFF_EXPLAIN_PLUGIN_ID, DiffExplainPlugin } from "./diff-explain";
import { GENERATIVE_UI_PLUGIN_ID, GenerativeUiPlugin } from "./generative-ui";
import type { HostPluginManager } from "./manager";
import { marketWatchPlugin } from "./market-watch";
import { pixelOfficePlugin } from "./pixel-office";
import { TRIAGE_PLUGIN_ID, TriagePlugin } from "./triage";

/** Default enablement map for top-level built-in host plugins. */
export const BUILTIN_PLUGIN_DEFAULTS: Readonly<Record<string, boolean>> = {
  [GENERATIVE_UI_PLUGIN_ID]: true,
  [CODE_REVIEW_PLUGIN_ID]: true,
  [DIFF_EXPLAIN_PLUGIN_ID]: true,
  [TRIAGE_PLUGIN_ID]: true,
  [marketWatchPlugin.manifest.id]: false,
  [pixelOfficePlugin.manifest.id]: true,
};

/** Register all top-level built-in host plugins on the shared manager. */
export function registerBuiltinPlugins(plugins: HostPluginManager): void {
  plugins.register(new GenerativeUiPlugin());
  plugins.register(new CodeReviewPlugin());
  plugins.register(new DiffExplainPlugin());
  plugins.register(new TriagePlugin());
  plugins.register(marketWatchPlugin);
  plugins.register(pixelOfficePlugin);
}

export {
  CODE_REVIEW_ACTION_ID,
  CODE_REVIEW_MANIFEST,
  CODE_REVIEW_PLUGIN_ID,
  CodeReviewPlugin,
  CodeReviewStore,
} from "./code-review";
export {
  DIFF_EXPLAIN_ACTION_ID,
  DIFF_EXPLAIN_MANIFEST,
  DIFF_EXPLAIN_PLUGIN_ID,
  DiffExplainPlugin,
  DiffExplainStore,
} from "./diff-explain";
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
export {
  TRIAGE_ACTION_ID,
  TRIAGE_MANIFEST,
  TRIAGE_PLUGIN_ID,
  TriagePlugin,
  TriageStore,
  analyzeTriageCandidates,
} from "./triage";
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
