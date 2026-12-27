/**
 * The talk between the host and its Computer Use helper (`native/computer-use/README.md`): one
 * JSON object a line over a Unix socket. This file is what the wire carries, read without trust.
 * Every reply is checked against the shape the protocol writes down before anyone acts on it: a
 * value that is not that shape is no reply at all (`parseHelperLine` says `malformed`, a result
 * parser returns `undefined`), and the caller fails the call rather than works with a half-made
 * value. Nothing here starts a process or opens a socket; that is `helper-link.ts`.
 *
 * How the helper writes what has no value: a field that is optional in its own types is left out
 * of the line (`path`, `signer`, a window's `title`, `menuPath`), and one it declares as nullable
 * is written `null` (`windowId`, `windowTitle`, `bounds`, `window`, `scale`, `screenshot`). Both
 * are read the same here, as the protocol says: a missing key and `null` are one. The lines the
 * helper's own encoder writes are kept in `native/computer-use/Tests/Fixtures/wire-lines.json`,
 * and `computer-wire-golden.test.ts` reads them through every parser below.
 */

/** The one protocol this host speaks. A helper that answers with another number is a `mismatch`. */
export const HELPER_PROTOCOL = 1;

/** One line of the socket is at most this long. A longer one is a broken stream, not a big reply. */
export const HELPER_MAX_LINE_BYTES = 8 * 1024 * 1024;

export const HELPER_METHODS = [
  "handshake",
  "status",
  "requestPermission",
  "apps",
  "resolve",
  "state",
  "launch",
  "click",
  "type",
  "set",
  "key",
  "scroll",
  "pause",
  "resume",
  "shutdown",
] as const;

export type HelperMethod = (typeof HELPER_METHODS)[number];

/**
 * The methods that do something to an app. Each carries an `actionId`, and the host never sends
 * one twice on its own initiative: whether it landed is the helper's action log that says
 * (`intents.ts`), not a retry.
 */
export const ACTION_METHODS: readonly HelperMethod[] = [
  "launch",
  "click",
  "type",
  "set",
  "key",
  "scroll",
];

export function isActionMethod(method: HelperMethod): boolean {
  return ACTION_METHODS.includes(method);
}

/**
 * How long the host waits for an answer: 30 seconds, and 45 for `state`, whose tree and
 * screenshot each have a watchdog in the helper. A wait that runs out is a failure of that call.
 */
export function methodTimeoutMs(method: HelperMethod): number {
  return method === "state" ? 45_000 : 30_000;
}

/** A reply the helper refused, with its own code (`target_changed`, `ref_stale`, `paused`, …). */
export class HelperFailureError extends Error {
  readonly code: string;
  readonly hint: string | undefined;
  constructor(code: string, message: string, hint?: string) {
    super(message);
    this.name = "HelperFailureError";
    this.code = code;
    this.hint = hint;
  }
}

/* ------------------------------------------------------------------ shapes */

/** The two macOS permissions only the helper holds. */
export interface HelperPermissions {
  accessibility: boolean;
  screenRecording: boolean;
  screenRecordingExpired: boolean;
}

/** What the helper can do, as its handshake says. A tool is served only for a `true` here. */
export interface HelperCapabilities {
  elements: boolean;
  screenshot: boolean;
  axActions: boolean;
  launch: boolean;
  treeDiff: boolean;
  syntheticInput: boolean;
  hotkey: boolean;
}

export interface HelperHandshake {
  protocol: number;
  version: string;
  platform: string;
  osVersion: string;
  /** False when the helper is not in an interactive console session: nothing is served then. */
  console: boolean;
  locked: boolean;
  capabilities: HelperCapabilities;
  permissions: HelperPermissions;
}

export interface HelperStatus {
  console: boolean;
  locked: boolean;
  permissions: HelperPermissions;
  busyApps: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AppWindow {
  windowId: number;
  title: string | null;
  minimized: boolean;
  otherSpace: boolean;
  bounds: Rect | null;
}

/**
 * One running regular app, as `apps` lists them. `signer` is a team id, `"adhoc"`, or null for
 * one that is unsigned or whose signature could not be read. `bundleId` is empty for an app that
 * has none, which the host refuses as a target it cannot name.
 */
export interface AppInfo {
  pid: number;
  bundleId: string;
  name: string;
  path: string | null;
  signer: string | null;
  hidden: boolean;
  windows: AppWindow[];
}

/**
 * Who a target turned out to be (`resolve`, and `launch`): what the host checks its lists
 * against, and what an action sends back as `expect` so the helper can refuse a changed target.
 * `bundleId` is empty for an app that has none.
 */
export interface TargetIdentity {
  pid: number;
  bundleId: string;
  name: string;
  path: string | null;
  signer: string | null;
  windowId: number | null;
  windowTitle: string | null;
  bounds: Rect | null;
}

export interface LaunchResult extends TargetIdentity {
  /** False when the app was running already. */
  launched: boolean;
}

export interface Screenshot {
  mime: string;
  width: number;
  height: number;
  /** Base64 of a JPEG or PNG; only ever in memory. */
  data: string;
}

export interface StateResult {
  pid: number;
  /** Empty for an app that has none. */
  bundleId: string;
  windowId: number | null;
  windowTitle: string | null;
  window: Rect | null;
  axStatus: string;
  /** One control a line, in the helper's own notation (`[e7] role=… frame=…`). */
  tree: string;
  isDiff: boolean;
  elements: number;
  changed: number;
  removed: number;
  unchanged: number;
  coordinateSpace: string;
  /** Screenshot pixels per window point; null when there is no screenshot and frames are points. */
  scale: number | null;
  screenshot: Screenshot | null;
}

/** What an action's verification says, in the helper's words. */
export const VERIFICATION_STATES = [
  "verified",
  "suspected_noop",
  "unverifiable",
  "landed",
  "failed",
] as const;
export type VerificationState = (typeof VERIFICATION_STATES)[number];

/**
 * The result of an action method. The fields differ by method (`delivery`, `menuPath`, `typed`,
 * `replayed`, …) and all go to the model as they came; what the host reads is `verification`,
 * when the helper sends one, to say whether the action landed.
 */
export interface ActionResult {
  readonly [field: string]: unknown;
  readonly verification?: { readonly state: VerificationState } | undefined;
}

/* ----------------------------------------------------------------- readers */

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function readInteger(value: unknown): number | undefined {
  const number = readNumber(value);
  return number !== undefined && Number.isInteger(number) ? number : undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * A field that is null on the wire when it has no value. A missing key is read the same, as the
 * protocol says: the helper leaves out what has none. A value that is neither is `undefined`,
 * which makes the reply no reply.
 */
function readNullable<T>(
  value: unknown,
  one: (item: unknown) => T | undefined,
): T | null | undefined {
  return value === undefined || value === null ? null : one(value);
}

/**
 * A bundle id as the helper writes it: a string, empty for an app that has none. A missing key
 * is read as empty, for the helper's own types let it leave one out; the host refuses an empty
 * one where it checks. Anything but a string is no bundle id the host can read.
 */
function readBundleId(value: unknown): string | undefined {
  return value === undefined || value === null ? "" : readString(value);
}

function readRect(value: unknown): Rect | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const x = readNumber(value.x);
  const y = readNumber(value.y);
  const width = readNumber(value.width);
  const height = readNumber(value.height);
  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

export function parsePermissions(
  value: unknown,
): HelperPermissions | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const accessibility = readBoolean(value.accessibility);
  const screenRecording = readBoolean(value.screenRecording);
  const screenRecordingExpired = readBoolean(value.screenRecordingExpired);
  if (
    accessibility === undefined ||
    screenRecording === undefined ||
    screenRecordingExpired === undefined
  ) {
    return undefined;
  }
  return { accessibility, screenRecording, screenRecordingExpired };
}

function parseCapabilities(value: unknown): HelperCapabilities | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const fields = [
    "elements",
    "screenshot",
    "axActions",
    "launch",
    "treeDiff",
    "syntheticInput",
    "hotkey",
  ];
  const read = new Map<string, boolean>();
  for (const field of fields) {
    const flag = readBoolean(value[field]);
    if (flag === undefined) {
      return undefined;
    }
    read.set(field, flag);
  }
  const at = (field: string): boolean => read.get(field) === true;
  return {
    elements: at("elements"),
    screenshot: at("screenshot"),
    axActions: at("axActions"),
    launch: at("launch"),
    treeDiff: at("treeDiff"),
    syntheticInput: at("syntheticInput"),
    hotkey: at("hotkey"),
  };
}

/** The `handshake` result. A protocol number that is not a number is no handshake. */
export function parseHandshake(value: unknown): HelperHandshake | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const protocol = readInteger(value.protocol);
  const version = readString(value.version);
  const platform = readString(value.platform);
  const osVersion = readString(value.osVersion);
  const onConsole = readBoolean(value.console);
  const locked = readBoolean(value.locked);
  const capabilities = parseCapabilities(value.capabilities);
  const permissions = parsePermissions(value.permissions);
  if (
    protocol === undefined ||
    version === undefined ||
    platform === undefined ||
    osVersion === undefined ||
    onConsole === undefined ||
    locked === undefined ||
    capabilities === undefined ||
    permissions === undefined
  ) {
    return undefined;
  }
  return {
    protocol,
    version,
    platform,
    osVersion,
    console: onConsole,
    locked,
    capabilities,
    permissions,
  };
}

export function parseStatus(value: unknown): HelperStatus | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const onConsole = readBoolean(value.console);
  const locked = readBoolean(value.locked);
  const permissions = parsePermissions(value.permissions);
  const busyApps = readInteger(value.busyApps);
  if (
    onConsole === undefined ||
    locked === undefined ||
    permissions === undefined ||
    busyApps === undefined
  ) {
    return undefined;
  }
  return { console: onConsole, locked, permissions, busyApps };
}

/** A window of `apps`: its `title` is left out when it has none, and read as null then. */
function parseWindow(value: unknown): AppWindow | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const windowId = readInteger(value.windowId);
  const title = readNullable(value.title, readString);
  const minimized = readBoolean(value.minimized);
  const otherSpace = readBoolean(value.otherSpace);
  const bounds = readNullable(value.bounds, readRect);
  if (
    windowId === undefined ||
    title === undefined ||
    minimized === undefined ||
    otherSpace === undefined ||
    bounds === undefined
  ) {
    return undefined;
  }
  return {
    windowId,
    title: title ?? null,
    minimized,
    otherSpace,
    bounds: bounds ?? null,
  };
}

/**
 * One app of `apps`. Every window of it is read; one that cannot be makes the app unreadable.
 * `path` and `signer` are left out by the helper for an app that has neither, and an app with
 * no bundle id comes with an empty one.
 */
export function parseApp(value: unknown): AppInfo | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const pid = readInteger(value.pid);
  const bundleId = readBundleId(value.bundleId);
  const name = readString(value.name);
  const path = readNullable(value.path, readString);
  const signer = readNullable(value.signer, readString);
  const hidden = readBoolean(value.hidden);
  if (!Array.isArray(value.windows)) {
    return undefined;
  }
  const windows: AppWindow[] = [];
  for (const one of value.windows) {
    const window = parseWindow(one);
    if (window === undefined) {
      return undefined;
    }
    windows.push(window);
  }
  if (
    pid === undefined ||
    bundleId === undefined ||
    name === undefined ||
    path === undefined ||
    signer === undefined ||
    hidden === undefined
  ) {
    return undefined;
  }
  return {
    pid,
    bundleId,
    name,
    path: path ?? null,
    signer: signer ?? null,
    hidden,
    windows,
  };
}

/** The `apps` result. A list with one bad entry is no list: nothing is dropped silently. */
export function parseApps(value: unknown): AppInfo[] | undefined {
  if (!isObject(value) || !Array.isArray(value.apps)) {
    return undefined;
  }
  const apps: AppInfo[] = [];
  for (const one of value.apps) {
    const app = parseApp(one);
    if (app === undefined) {
      return undefined;
    }
    apps.push(app);
  }
  return apps;
}

/**
 * Who the helper says a target is (`resolve`, and `launch` under it). The window fields come as
 * `null` when the app has no window to pick; `path` and `signer` are left out when it has neither.
 */
export function parseIdentity(value: unknown): TargetIdentity | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const pid = readInteger(value.pid);
  const bundleId = readBundleId(value.bundleId);
  const name = readString(value.name);
  const path = readNullable(value.path, readString);
  const signer = readNullable(value.signer, readString);
  const windowId = readNullable(value.windowId, readInteger);
  const windowTitle = readNullable(value.windowTitle, readString);
  const bounds = readNullable(value.bounds, readRect);
  if (
    pid === undefined ||
    bundleId === undefined ||
    name === undefined ||
    path === undefined ||
    signer === undefined ||
    windowId === undefined ||
    windowTitle === undefined ||
    bounds === undefined
  ) {
    return undefined;
  }
  return {
    pid,
    bundleId,
    name,
    path: path ?? null,
    signer: signer ?? null,
    windowId: windowId ?? null,
    windowTitle: windowTitle ?? null,
    bounds: bounds ?? null,
  };
}

export function parseLaunch(value: unknown): LaunchResult | undefined {
  const identity = parseIdentity(value);
  if (identity === undefined || !isObject(value)) {
    return undefined;
  }
  const launched = readBoolean(value.launched);
  return launched === undefined ? undefined : { ...identity, launched };
}

function parseScreenshot(value: unknown): Screenshot | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const mime = readString(value.mime);
  const width = readInteger(value.width);
  const height = readInteger(value.height);
  const data = readString(value.data);
  if (
    mime === undefined ||
    width === undefined ||
    height === undefined ||
    data === undefined
  ) {
    return undefined;
  }
  if (mime !== "image/jpeg" && mime !== "image/png") {
    return undefined;
  }
  if (width <= 0 || height <= 0 || data === "") {
    return undefined;
  }
  return { mime, width, height, data };
}

/**
 * The `state` result. `scale` is null and `screenshot` null when no screenshot was taken; the
 * frames in `tree` are the window's points then.
 */
export function parseState(value: unknown): StateResult | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const pid = readInteger(value.pid);
  const bundleId = readBundleId(value.bundleId);
  const windowId = readNullable(value.windowId, readInteger);
  const windowTitle = readNullable(value.windowTitle, readString);
  const window = readNullable(value.window, readRect);
  const axStatus = readString(value.axStatus);
  const tree = readString(value.tree);
  const isDiff = readBoolean(value.isDiff);
  const elements = readInteger(value.elements);
  const changed = readInteger(value.changed);
  const removed = readInteger(value.removed);
  const unchanged = readInteger(value.unchanged);
  const coordinateSpace = readString(value.coordinateSpace);
  const scale = readNullable(value.scale, readNumber);
  const screenshot = readNullable(value.screenshot, parseScreenshot);
  if (
    pid === undefined ||
    bundleId === undefined ||
    windowId === undefined ||
    windowTitle === undefined ||
    window === undefined ||
    axStatus === undefined ||
    tree === undefined ||
    isDiff === undefined ||
    elements === undefined ||
    changed === undefined ||
    removed === undefined ||
    unchanged === undefined ||
    coordinateSpace === undefined ||
    scale === undefined ||
    screenshot === undefined
  ) {
    return undefined;
  }
  return {
    pid,
    bundleId,
    windowId: windowId ?? null,
    windowTitle: windowTitle ?? null,
    window: window ?? null,
    axStatus,
    tree,
    isDiff,
    elements,
    changed,
    removed,
    unchanged,
    coordinateSpace,
    scale: scale ?? null,
    screenshot: screenshot ?? null,
  };
}

/**
 * The `requestPermission` result: the permissions under their own key, as the helper writes them
 * (`{"permissions":{…}}`), unlike the handshake's and `status`'s, which carry them flat.
 */
export function parsePermissionResult(
  value: unknown,
): HelperPermissions | undefined {
  return isObject(value) ? parsePermissions(value.permissions) : undefined;
}

function verificationStateOf(value: unknown): VerificationState | undefined {
  return VERIFICATION_STATES.find((one) => one === value);
}

/**
 * The result of an action method: any object but a verified `verification` when there is one.
 * A `verification` that is not `{ state: … }` with a state the protocol names is a malformed
 * result, for a "landed" the host cannot read is worth nothing.
 */
export function parseActionResult(value: unknown): ActionResult | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  if (value.verification === undefined) {
    return { ...value };
  }
  if (!isObject(value.verification)) {
    return undefined;
  }
  const state = verificationStateOf(value.verification.state);
  return state === undefined
    ? undefined
    : { ...value, verification: { state } };
}

/** `pause` and `resume` answer with whether the helper is paused now. */
export function parsePaused(value: unknown): boolean | undefined {
  return isObject(value) ? readBoolean(value.paused) : undefined;
}

/* ------------------------------------------------------------- the stream */

export interface HelperReplyError {
  code: string;
  message: string;
  hint?: string | undefined;
}

function parseReplyError(value: unknown): HelperReplyError | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const code = readString(value.code);
  const message = readString(value.message);
  if (code === undefined || code === "" || message === undefined) {
    return undefined;
  }
  const hint = readString(value.hint);
  return { code, message, ...(hint === undefined ? {} : { hint }) };
}

/** One line the helper sent. `malformed` is anything else: it is dropped, and nothing waits on it. */
export type HelperLine =
  | { readonly type: "ready"; readonly protocol: number }
  | { readonly type: "unauthorized"; readonly message: string }
  | {
      readonly type: "reply";
      readonly id: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly type: "reply";
      readonly id: string;
      readonly ok: false;
      readonly error: HelperReplyError;
    }
  | {
      readonly type: "notification";
      readonly method: string;
      readonly params: unknown;
    }
  | { readonly type: "malformed" };

export function parseHelperLine(line: string): HelperLine | undefined {
  const parsed = parseJson(line);
  if (!isObject(parsed)) {
    return undefined;
  }
  if (parsed.type === "ready") {
    const protocol = readInteger(parsed.protocol);
    return protocol === undefined ? undefined : { type: "ready", protocol };
  }
  if (parsed.type === "error") {
    const error = parseReplyError(parsed.error);
    if (error !== undefined && error.code === "unauthorized") {
      return { type: "unauthorized", message: error.message };
    }
    return undefined;
  }
  if (parsed.type === "notification") {
    const method = readString(parsed.method);
    return method === undefined || method === ""
      ? undefined
      : { type: "notification", method, params: parsed.params };
  }
  const id = readString(parsed.id);
  if (id === undefined || id === "") {
    return undefined;
  }
  if (parsed.ok === true) {
    return { type: "reply", id, ok: true, result: parsed.result };
  }
  if (parsed.ok === false) {
    const error = parseReplyError(parsed.error);
    return error === undefined
      ? undefined
      : { type: "reply", id, ok: false, error };
  }
  return undefined;
}

/** What a text says, or nothing when it is not JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** `{"type":"auth","token":"…"}`: the first and only line the host sends before `ready`. */
export function authLine(token: string): string {
  return `${JSON.stringify({ type: "auth", token })}\n`;
}

/** A request as it goes on the wire. */
export function requestLine(
  id: string,
  method: HelperMethod,
  params: Record<string, unknown>,
): string {
  return `${JSON.stringify({ id, method, params })}\n`;
}

/** The `permissionsChanged` notification, when the line is one. */
export function permissionsChangedOf(
  line: HelperLine,
): HelperPermissions | undefined {
  return line.type === "notification" && line.method === "permissionsChanged"
    ? parsePermissions(
        isObject(line.params) ? line.params.permissions : undefined,
      )
    : undefined;
}

/* ----------------------------------------------------------------- targets */

/** A target as the model names it: by bundle id or by pid, a window optional. */
export interface HelperTarget {
  readonly bundleId?: string | undefined;
  readonly pid?: number | undefined;
  readonly windowId?: number | undefined;
}

/** What an action sends back as `expect`: the identity the host resolved and checked. */
export interface Expect {
  readonly pid: number;
  readonly bundleId: string;
  readonly windowId: number | null;
}

export function expectOf(identity: TargetIdentity): Expect {
  return {
    pid: identity.pid,
    bundleId: identity.bundleId,
    windowId: identity.windowId,
  };
}
