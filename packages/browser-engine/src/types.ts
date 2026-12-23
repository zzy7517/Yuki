/**
 * Public type contracts for `@yuki/browser-engine`.
 */

export type RuntimeMode = "managed" | "attach";

export type PlatformKind = "linux" | "darwin" | "win32";

export type ControllerMode = "idle" | "agent" | "human";

export type ActionActor = "agent" | "human";

export type BrowserContextSpec =
  | "default"
  | "incognito"
  | { readonly isolated: string };

export interface Viewport {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
}

export interface CdpSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (data: string) => void): () => void;
  onClose(handler: (code: number, reason: string) => void): () => void;
  onError(handler: (error: Error) => void): () => void;
}

export type CdpSocketFactory = (wsUrl: string) => Promise<CdpSocket>;

export type FetchLike = (
  input: string,
  init?: {
    readonly signal?: AbortSignal;
    readonly redirect?: "error" | "follow" | "manual";
  },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}>;

export interface CommandOutput {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<CommandOutput>;

export interface ManagedLaunchOptions {
  readonly executablePath?: string;
  /** Base data directory (defaults to `~/.yuki`). Profiles live under `<dataDir>/browser-profiles/<profileName>`. */
  readonly dataDir?: string;
  /** Default persistent profile name (defaults to `"default"`). */
  readonly profileName?: string;
  /** Launch headless (`--headless=new`). Defaults to `true`. */
  readonly headless?: boolean;
  /** Add `--no-sandbox` / `--disable-setuid-sandbox` for unprivileged containers. */
  readonly noSandbox?: boolean;
  /** Additional Chromium CLI flags appended after defaults. */
  readonly extraArgs?: readonly string[];
  /** Startup timeout waiting for DevTools WS URL (default 15_000 ms). */
  readonly launchTimeoutMs?: number;
  /** Environment override (defaults to `process.env`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface AttachOptions {
  /**
   * Loopback target for attaching to an already-running Chrome instance:
   * - port number (e.g. `9222`)
   * - `http://127.0.0.1:9222` / `http://localhost:9222` / `http://[::1]:9222`
   * - `ws://127.0.0.1:9222/devtools/browser/...`
   */
  readonly target: number | string;
  /** Timeout when probing `/json/version` (default 5_000 ms). */
  readonly connectTimeoutMs?: number;
}

export interface TabLimits {
  /** Max live tabs per logical scope (default 5). */
  readonly maxPerScope?: number;
  /** Max live tabs across the engine (default 16). */
  readonly maxTotal?: number;
}

export interface IdlePolicy {
  /** Exit managed Chromium process after this long with 0 live tabs (default 10 min; 0 disables). */
  readonly browserIdleTimeoutMs?: number;
  /** Reap unviewed, inactive tabs after this long (default 45 min; 0 disables). */
  readonly tabIdleTimeoutMs?: number;
  /** Sweep interval for checking idle tabs (default 60_000 ms). */
  readonly tabSweepIntervalMs?: number;
}

export interface DialogHandlingPolicy {
  readonly onDialog?: (dialog: JavaScriptDialogInfo) => {
    readonly accept: boolean;
    readonly promptText?: string;
  };
}

export interface JavaScriptDialogInfo {
  readonly type: "alert" | "confirm" | "prompt" | "beforeunload";
  readonly message: string;
  readonly url: string;
  readonly defaultPrompt?: string;
}

export interface DialogHandledRecord {
  readonly type: JavaScriptDialogInfo["type"];
  readonly message: string;
  readonly accepted: boolean;
}

export interface BrowserEngineOptions {
  readonly mode?: RuntimeMode;
  readonly managed?: ManagedLaunchOptions;
  readonly attach?: AttachOptions;
  readonly limits?: TabLimits;
  readonly idle?: IdlePolicy;
  readonly defaultViewport?: Viewport;
  readonly defaultAllowedUploadRoots?: readonly string[];
  readonly dialogPolicy?: DialogHandlingPolicy;
  readonly cdpCommandTimeoutMs?: number;
  /** Optional dependency injection hooks (primarily for tests). */
  readonly socketFactory?: CdpSocketFactory;
  readonly fetchImpl?: FetchLike;
  readonly launchManaged?: (options?: ManagedLaunchOptions) => Promise<{
    readonly wsUrl: string;
    readonly pid: number | undefined;
    readonly executablePath: string;
    readonly userDataDir: string;
    onExit(
      handler: (code: number | null, signal: NodeJS.Signals | null) => void,
    ): () => void;
    close(): Promise<void>;
  }>;
  readonly now?: () => number;
  readonly platform?: PlatformKind;
  readonly onEvent?: (event: EngineEvent) => void;
}

export type ChromeDiscoverySource =
  | "explicit"
  | "env"
  | "system"
  | "managed"
  | "none";

export interface DiagnosticIssue {
  readonly severity: "error" | "warning" | "info";
  readonly code:
    | "BROWSER_MISSING"
    | "MISSING_ZH_FONTS"
    | "SANDBOX_HINT"
    | "VERSION_CHECK_FAILED";
  readonly message: string;
  readonly hint?: string;
}

export interface BrowserDoctorReport {
  readonly ok: boolean;
  readonly platform: PlatformKind;
  readonly executablePath: string | null;
  readonly source: ChromeDiscoverySource;
  readonly version: string | null;
  readonly issues: readonly DiagnosticIssue[];
}

export interface OpenTabOptions {
  readonly url?: string;
  /** Logical scope owning this tab (used for per-scope tab limits; defaults to `"default"`). */
  readonly scope?: string;
  /** Browser context isolation mode (defaults to `"default"` persistent profile). */
  readonly context?: BrowserContextSpec;
  readonly viewport?: Viewport;
  readonly allowedUploadRoots?: readonly string[];
}

export interface TabInfo {
  readonly tabId: string;
  readonly targetId: string;
  readonly scope: string;
  readonly contextKey: string;
  readonly url: string;
  readonly title: string;
  readonly loading: boolean;
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly controller: ControllerMode;
  readonly secretTaint: boolean;
  readonly consoleErrorCount: number;
  readonly viewerCount: number;
  readonly createdAt: number;
  readonly lastActivityAt: number;
}

export interface ActionEffects {
  readonly urlChanged: boolean;
  readonly url: string;
  readonly title: string;
  readonly newConsoleErrors: readonly string[];
  readonly loadError: string | null;
  readonly dialogsHandled: readonly DialogHandledRecord[];
  readonly openedTabIds: readonly string[];
}

export interface NavigateOptions {
  readonly timeoutMs?: number;
  readonly actor?: ActionActor;
}

export interface NavigateResult {
  readonly url: string;
  readonly title: string;
  readonly effects: ActionEffects;
}

export interface ReloadOptions {
  readonly ignoreCache?: boolean;
  readonly timeoutMs?: number;
  readonly actor?: ActionActor;
}

export interface ActionResult {
  readonly ok: true;
  readonly effects: ActionEffects;
}

export interface SnapshotRefEntry {
  readonly ref: string;
  readonly backendDOMNodeId: number;
  readonly role: string;
  readonly name: string;
  readonly value?: string;
}

export interface SnapshotOptions {
  /** Only include interactive elements (buttons, links, inputs, etc.). */
  readonly interactive?: boolean;
  /** Return incremental line diff against the tab's previous snapshot. */
  readonly delta?: boolean;
  /** Optional CSS selector scoping the snapshot subtree. */
  readonly selector?: string;
  /** Maximum `@eN` refs to emit (default 500). */
  readonly maxRefs?: number;
  /** Maximum character budget for the YAML text (default 60_000). */
  readonly maxChars?: number;
}

export interface SnapshotResult {
  readonly url: string;
  readonly title: string;
  readonly yaml: string;
  readonly refs: readonly SnapshotRefEntry[];
  readonly isDelta: boolean;
  readonly changed: boolean;
  readonly truncated: boolean;
  readonly totalRefs: number;
  readonly charCount: number;
}

export interface ScreenshotOptions {
  readonly fullPage?: boolean;
  readonly format?: "png" | "jpeg";
  readonly quality?: number;
}

export interface ScreenshotResult {
  readonly format: "png" | "jpeg";
  readonly dataBase64: string;
  readonly width: number;
  readonly height: number;
}

export type ConsoleLevel =
  | "log"
  | "info"
  | "warn"
  | "error"
  | "debug"
  | "trace"
  | "other";

export interface ConsoleEntry {
  readonly seq: number;
  readonly timestamp: number;
  readonly level: ConsoleLevel;
  readonly text: string;
  readonly source: "console" | "exception" | "log";
  readonly url?: string;
  readonly lineNumber?: number;
}

export interface ConsoleOptions {
  readonly limit?: number;
  readonly level?: ConsoleLevel;
}

export interface NetworkEntry {
  readonly requestId: string;
  readonly url: string;
  readonly method: string;
  readonly resourceType?: string;
  readonly status?: number;
  readonly statusText?: string;
  readonly mimeType?: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly failed?: boolean;
  readonly errorText?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly encodedDataLength?: number;
  readonly responseBody?: string;
  readonly responseBodyBase64Encoded?: boolean;
}

export interface NetworkOptions {
  readonly limit?: number;
  readonly urlContains?: string;
  /** Fetching bodies is hard-blocked while `secretTaint` is active. */
  readonly includeBody?: boolean;
}

export type ElementTarget =
  | string
  | { readonly ref: string }
  | { readonly selector: string }
  | { readonly x: number; readonly y: number };

export interface ClickOptions {
  readonly button?: "left" | "middle" | "right";
  readonly clickCount?: number;
  readonly modifiers?: number;
  readonly actor?: ActionActor;
}

export interface FillOptions {
  readonly actor?: ActionActor;
}

export interface TypeOptions {
  readonly delayMs?: number;
  readonly actor?: ActionActor;
}

export interface PressOptions {
  readonly modifiers?: number;
  readonly actor?: ActionActor;
}

export interface SelectOptions {
  readonly actor?: ActionActor;
}

export interface ScrollOptions {
  readonly target?: Exclude<
    ElementTarget,
    { readonly x: number; readonly y: number }
  >;
  readonly x?: number;
  readonly y?: number;
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly actor?: ActionActor;
}

export interface UploadOptions {
  readonly allowedRoots?: readonly string[];
  readonly actor?: ActionActor;
}

export interface WaitOptions {
  readonly text?: string;
  readonly url?: string;
  readonly selector?: string;
  readonly networkIdle?: boolean;
  readonly delayMs?: number;
  /** Capped at 30_000 ms. */
  readonly timeoutMs?: number;
  readonly actor?: ActionActor;
}

export interface EvaluateOptions {
  readonly awaitPromise?: boolean;
  readonly actor?: ActionActor;
}

export interface EvaluateResult {
  readonly value: unknown;
  readonly exception?: string;
  readonly effects: ActionEffects;
}

export interface ScreencastFrame {
  readonly seq: number;
  readonly dataBase64: string;
  readonly width: number;
  readonly height: number;
  readonly quality: number;
  readonly timestamp: number;
}

export interface ScreencastAttachOptions {
  readonly viewport?: Viewport;
  readonly onFrame: (frame: ScreencastFrame) => void;
}

export interface ScreencastStats {
  readonly viewerCount: number;
  readonly running: boolean;
  readonly currentQuality: number;
  readonly droppedFrames: number;
  readonly deliveredFrames: number;
}

export type HumanInputEvent =
  | {
      readonly kind: "mouse";
      readonly action: "move" | "down" | "up";
      readonly x: number;
      readonly y: number;
      readonly button?:
        | "none"
        | "left"
        | "middle"
        | "right"
        | "back"
        | "forward";
      readonly clickCount?: number;
      readonly modifiers?: number;
    }
  | {
      readonly kind: "wheel";
      readonly x: number;
      readonly y: number;
      readonly deltaX: number;
      readonly deltaY: number;
      readonly modifiers?: number;
    }
  | {
      readonly kind: "key";
      readonly action: "down" | "up";
      readonly key: string;
      readonly code?: string;
      readonly text?: string;
      readonly windowsVirtualKeyCode?: number;
      readonly modifiers?: number;
    }
  | {
      readonly kind: "insertText";
      readonly text: string;
    };

export type ClipboardActionKind = "copy" | "cut" | "paste" | "selectAll";

export interface SelectPopupOption {
  readonly index: number;
  readonly label: string;
  readonly disabled?: boolean;
  readonly selected?: boolean;
  readonly groupLabel?: string;
}

export interface SelectPopupInfo {
  readonly popupId: string;
  readonly bounds: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly multiple: boolean;
  readonly options: readonly SelectPopupOption[];
}

export type DownloadEventState = "started" | "completed" | "canceled";

export interface DownloadEventInfo {
  readonly downloadId: string;
  readonly filename: string;
  readonly url: string;
  readonly state: DownloadEventState;
  readonly receivedBytes: number;
  readonly totalBytes: number;
}

export interface DownloadChunk {
  readonly downloadId: string;
  readonly dataBase64: string;
  readonly totalBytes: number;
  readonly eof: boolean;
}

export type EngineEvent =
  | {
      readonly type: "tabOpened";
      readonly tab: TabInfo;
      readonly isPopup?: boolean;
    }
  | {
      readonly type: "tabClosed";
      readonly tabId: string;
      readonly reason:
        | "explicit"
        | "idle_reaped"
        | "lru_evicted"
        | "target_destroyed"
        | "engine_closed";
      readonly lastUrl: string;
    }
  | { readonly type: "tabStateChanged"; readonly tab: TabInfo }
  | {
      readonly type: "selectPopup";
      readonly tabId: string;
      readonly popup: SelectPopupInfo;
    }
  | {
      readonly type: "download";
      readonly tabId: string;
      readonly download: DownloadEventInfo;
    }
  | {
      readonly type: "browserStarted";
      readonly mode: RuntimeMode;
      readonly wsUrl: string;
    }
  | {
      readonly type: "browserStopped";
      readonly reason: "explicit" | "idle_timeout" | "exited";
    };
