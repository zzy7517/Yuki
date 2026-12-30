/**
 * Compatibility re-export of the Scenario B desktop browser companion.
 *
 * Relocated to `@yuki/browser-engine/companion`; kept as a thin forwarding shim until
 * Phase 5 deletes obsolete `apps/host/src/` files.
 */
export {
  createBrowserHostCompanion,
  DEFAULT_ATTACH_PORT,
  DEFAULT_BROWSER_IDLE_TIMEOUT_MS,
  DEFAULT_CLIENT_COMMAND_TIMEOUT_MS,
  DEFAULT_MAX_TABS_PER_SCOPE,
  DEFAULT_MAX_TOTAL_TABS,
  DEFAULT_TAB_IDLE_TIMEOUT_MS,
  DEFAULT_TAB_SWEEP_INTERVAL_MS,
  errorToProtocolError,
  parseCompanionCliArgs,
  runBrowserCompanionCli,
  runBrowserCompanionStdio,
} from "@yuki/browser-engine/companion";
export type {
  BrowserHostCompanion,
  BrowserHostCompanionOptions,
  CompanionInboundFrame,
  CompanionOutboundFrame,
  CompanionStdioOptions,
  LocalHostEngineFactoryInput,
} from "@yuki/browser-engine/companion";
