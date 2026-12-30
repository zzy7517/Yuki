export {
  buildAriaSnapshot,
  DEFAULT_MAX_SNAPSHOT_CHARS,
  DEFAULT_MAX_SNAPSHOT_REFS,
  INTERACTIVE_ROLES,
  parseRawAxNodes,
} from "./aria-snapshot";
export type { BuiltSnapshot, RawAxNode } from "./aria-snapshot";

export { CdpConnection, createNativeWebSocket } from "./cdp";
export type { CdpEventHandler, CdpParams, CdpResult } from "./cdp";
export { CdpSession } from "./cdp-session";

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
} from "./companion";
export type {
  BrowserHostCompanion,
  BrowserHostCompanionOptions,
  CompanionInboundFrame,
  CompanionOutboundFrame,
  CompanionStdioOptions,
  LocalHostEngineFactoryInput,
} from "./companion";

export { BrowserEngine } from "./engine";

export { BrowserEngineError, isBrowserEngineError } from "./errors";
export type { BrowserEngineErrorCode } from "./errors";

export {
  hasNonShiftModifier,
  parseKeyChord,
  resolveKeyDefinition,
} from "./key-map";
export type { KeyDefinition, ParsedKeyChord } from "./key-map";

export { RingBuffer } from "./ring-buffer";
export type { RingBufferOptions, SequencedEntry } from "./ring-buffer";

export {
  buildManagedLaunchArgs,
  buildProxyArgs,
  detectPlatform,
  discoverChromeExecutable,
  launchManagedChromium,
  MANDATORY_PROXY_BYPASS_LIST,
  probeBrowserEnvironment,
  resolveAttachEndpoint,
  resolveProfileDirectory,
} from "./runtime";
export type {
  DiscoverChromeOptions,
  DiscoveryResult,
  ManagedBrowserProcess,
  ManagedLaunchArgsInput,
  ProbeEnvironmentOptions,
  ResolvedAttachEndpoint,
} from "./runtime";

export {
  DEFAULT_MAX_FRAME_BYTES,
  ScreencastController,
} from "./screencast";
export type { ScreencastControllerOptions } from "./screencast";

export {
  BrowserNodeRunnerError,
  createBrowserNodeRunner,
  isBrowserNodeRunnerError,
  mapEngineErrorCode,
  toBrowserProtocolError,
} from "./node-runner";
export type {
  BrowserNodeRunner,
  BrowserNodeRunnerDownloadEvent,
  BrowserNodeRunnerFrameEvent,
  BrowserNodeRunnerOptions,
  BrowserNodeRunnerPopupEvent,
  BrowserNodeRunnerSelectPopupEvent,
  BrowserNodeRunnerStatus,
} from "./node-runner";

export {
  assertEvaluateSize,
  assertLoopbackWebSocketUrl,
  assertNotSecretTainted,
  clampWaitTimeoutMs,
  isLoopbackHostname,
  MAX_EVALUATE_BYTES,
  MAX_NAVIGATION_URL_LENGTH,
  MAX_WAIT_TIMEOUT_MS,
  narrowUploadRoots,
  parseLoopbackAttachTarget,
  SENSITIVE_HEADER_NAMES,
  stripSensitiveHeaders,
  validateNavigationUrl,
  validateUploadPaths,
} from "./security";
export type { ParsedAttachTarget, SecretTaintOperation } from "./security";

export { BrowserTab } from "./tab";
export type { BrowserTabInit } from "./tab";

export type {
  ActionActor,
  ActionEffects,
  ActionResult,
  AttachOptions,
  BrowserContextSpec,
  BrowserDoctorReport,
  BrowserEngineOptions,
  CdpSocket,
  CdpSocketFactory,
  ChromeDiscoverySource,
  ClickOptions,
  ClipboardActionKind,
  CommandOutput,
  CommandRunner,
  ConsoleEntry,
  ConsoleLevel,
  ConsoleOptions,
  ControllerMode,
  DiagnosticIssue,
  DialogHandledRecord,
  DialogHandlingPolicy,
  DownloadChunk,
  DownloadEventInfo,
  DownloadEventState,
  ElementTarget,
  EngineEvent,
  EvaluateOptions,
  EvaluateResult,
  FetchLike,
  FillOptions,
  HumanInputEvent,
  IdlePolicy,
  JavaScriptDialogInfo,
  ManagedLaunchOptions,
  NavigateOptions,
  NavigateResult,
  NetworkEntry,
  NetworkOptions,
  OpenTabOptions,
  PlatformKind,
  PressOptions,
  ReloadOptions,
  RuntimeMode,
  ScreencastAttachOptions,
  ScreencastFrame,
  ScreencastStats,
  ScreenshotOptions,
  ScreenshotResult,
  ScrollOptions,
  SelectOptions,
  SelectPopupInfo,
  SelectPopupOption,
  SnapshotOptions,
  SnapshotRefEntry,
  SnapshotResult,
  TabInfo,
  TabLimits,
  TypeOptions,
  UploadOptions,
  Viewport,
  WaitOptions,
} from "./types";
