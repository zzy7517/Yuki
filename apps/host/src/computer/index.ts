/**
 * Computer use: what stands between an agent's tool call and the Mac's apps. The helper
 * (`native/computer-use/`) sees and acts; this decides whether a call gets that far, and keeps
 * what a person decided: the master switch, whether to ask before an app, the apps they allowed,
 * and the pause.
 *
 * The gate, in this order, each a refusal before the next:
 *
 * 1. The master switch is on, and nothing is paused.
 * 2. The host is on a Mac, the session's machine is this one, and the session is a Worker's or
 *    an ordinary chat's, not a Leader's (`mcp/computer.ts` and `Tasks.serveComputerTools`).
 * 3. The helper says who the target is (`resolve`), and the host checks its own copy of the
 *    forbidden list before anything else is asked of it (`blocked.ts`).
 * 4. Approval: `auto`, or the app is on the allow list (bundle id and signer), or the turn holds
 *    an "allow this turn" grant. Otherwise the call returns at once with `awaiting_approval`, a
 *    question is put to the person (`approvals.ts`), and nothing is sent.
 * 5. Only then is the helper asked, an action under an id the host recorded first (`intents.ts`).
 *
 * Any step that cannot tell refuses. There is no "could not read, so allowed".
 *
 * Loosening is a person's: turning the switch on, switching to `auto`, and resuming carry a
 * proof, the four digits on the settings page. That code is made the first time it is needed and
 * stays for as long as this host runs: the status operation answers the same one the state
 * pushes, so a page that read either is never holding a code that was already retired, whoever
 * else refreshed. Each question put to a person carries a code of its own (`ComputerUseAsk.proofCode`),
 * made for that card alone and never the settings page's, so one client answering a card does not
 * spoil the code another is looking at. No tool of the agent's ever shows either.
 * Turning off, asking again, pausing and revoking an app need none.
 */
import { randomInt } from "node:crypto";
import type {
  ComputerUseApp,
  ComputerUseApproval,
  ComputerUseProblem,
  ComputerUseStatus,
  InteractionView,
} from "@yuki/client-contracts";
import type { Settings } from "../settings";
import { Refusal } from "@yuki/host-core/wire";
import {
  Approvals,
  type ApprovalTarget,
  type AskSource,
  signerOf,
} from "./approvals";
import {
  adviceFor,
  COMPUTER_TOOL_NAMES,
  type CallRefusal,
  type ComputerToolName,
  refusalOf,
  type SessionBinding,
  TOOL_CAPABILITY,
} from "./calls";
import {
  HelperLink,
  type HelperSystem,
  type HelperTimings,
} from "./helper-link";
import { Intents } from "./intents";
import {
  type HelperMethod,
  type HelperPermissions,
  type HelperTarget,
  parseIdentity,
  parsePermissionResult,
  type TargetIdentity,
} from "./protocol";
import { ComputerSession } from "./session";

export {
  adviceFor,
  COMPUTER_TOOL_NAMES,
  intentKey,
  type CallRefusal,
  type ComputerToolName,
  refusalOf,
  type RunResult,
  type RunSpec,
  type SessionBinding,
} from "./calls";
export { ComputerSession } from "./session";

/** The host's settings keys (`settings.ts`): the decisions have no table of their own. */
export const COMPUTER_ENABLED_KEY = "computerUse.enabled";
export const COMPUTER_APPROVAL_KEY = "computerUse.approval";
export const COMPUTER_APPS_KEY = "computerUse.apps";
/** The pause outlives a host restart, for a restart is not a person resuming. */
export const COMPUTER_PAUSED_KEY = "computerUse.paused";

/** What a test or a custom launch hands in for the helper; the machine's own otherwise. */
export interface ComputerUseOptions {
  /** The platform the host runs on; a test says `darwin` on another one. */
  readonly platform?: NodeJS.Platform | undefined;
  /** Whether this is a packaged app (`YUKI_PACKAGED === "1"`). */
  readonly packaged?: boolean | undefined;
  /** `YUKI_COMPUTER_USE_HELPER`: an app bundle or an executable, in development. */
  readonly helper?: string | undefined;
  readonly timings?: Partial<HelperTimings> | undefined;
  readonly system?: HelperSystem | undefined;
  readonly now?: (() => number) | undefined;
  /** How a new action is given its `actionId`; the machine's own (a UUID) otherwise. */
  readonly actionId?: (() => string) | undefined;
}

export interface ComputerUseDeps {
  readonly dataDir: string;
  readonly settings: Settings;
  readonly warn: (message: string) => void;
  /** Told when the status or the allow list moved: the client's page is redrawn. */
  readonly changed: () => void;
  /** Told when a question to a person was asked, answered or ended: the inbox is redrawn. */
  readonly inbox: () => void;
  readonly options?: ComputerUseOptions | undefined;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The allow list as kept. Undefined for a shape this host cannot read: nothing is allowed on it. */
export function parseAppsSetting(value: unknown): ComputerUseApp[] | undefined {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const apps: ComputerUseApp[] = [];
  for (const one of value) {
    if (
      !isObject(one) ||
      typeof one.bundleId !== "string" ||
      typeof one.appName !== "string" ||
      typeof one.approvedAt !== "number" ||
      !(one.lastUsedAt === null || typeof one.lastUsedAt === "number") ||
      typeof one.useCount !== "number" ||
      (one.signer !== undefined && typeof one.signer !== "string")
    ) {
      return undefined;
    }
    const app: ComputerUseApp = {
      bundleId: one.bundleId,
      appName: one.appName,
      approvedAt: one.approvedAt,
      lastUsedAt: one.lastUsedAt,
      useCount: one.useCount,
    };
    apps.push(
      typeof one.signer === "string" ? { ...app, signer: one.signer } : app,
    );
  }
  return apps;
}

/** Whether a value is one of the two approval modes. */
function isApproval(value: string): value is ComputerUseApproval {
  return value === "ask" || value === "auto";
}

/** The one reason the host pauses for: a person's. A session stopping is never one, for a stopped session makes no calls, and a pause on its behalf would stop every other session too. */
export type ComputerPauseReason = "user";

export class ComputerUse {
  readonly #deps: ComputerUseDeps;
  readonly #platform: string;
  readonly #now: () => number;
  readonly #link: HelperLink;
  readonly #approvals: Approvals;
  readonly #intents: Intents;
  #permissions: HelperPermissions | undefined;
  /** The code on the settings page; made when first needed, and the same for this host's life. */
  #proof: string | undefined;
  #paused: boolean;
  #pausedReason: ComputerPauseReason | null;

  constructor(deps: ComputerUseDeps) {
    this.#deps = deps;
    const options = deps.options ?? {};
    this.#platform = options.platform ?? process.platform;
    this.#now = options.now ?? Date.now;
    const warn = deps.warn;
    const push = (): void => {
      deps.changed();
    };
    this.#link = new HelperLink({
      dataDir: deps.dataDir,
      packaged: options.packaged ?? process.env.YUKI_PACKAGED === "1",
      helper: options.helper ?? process.env.YUKI_COMPUTER_USE_HELPER,
      moduleDir: import.meta.dirname,
      warn,
      onStanding: push,
      onPermissions: (permissions): void => {
        this.#permissions = permissions;
        push();
      },
      // The pause is the host's to keep: a helper that started again is told it at once.
      onHandshake: async (): Promise<void> => {
        if (this.#paused) {
          await this.#link.send("pause", { reason: "user" });
        }
      },
      ...(options.timings === undefined ? {} : { timings: options.timings }),
      ...(options.system === undefined ? {} : { system: options.system }),
    });
    this.#approvals = new Approvals({
      file: `${this.#link.dir}/approvals.json`,
      ...(options.now === undefined ? {} : { now: options.now }),
      warn,
      // A question moved: the inbox lists it, and the page says what is waiting.
      changed: (): void => {
        push();
        deps.inbox();
      },
      allowAlways: (target, appName): void => {
        this.allowApp(target, appName);
      },
      // Each card gets a code of its own; the settings page keeps the one it has.
      newCode: (): string => this.#newProof(),
    });
    this.#intents = new Intents(`${this.#link.dir}/intents.json`, {
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.actionId === undefined ? {} : { newId: options.actionId }),
      warn,
    });
    // A value that is not the shape is still a pause: unknown is not "go on". Whoever paused,
    // it reads as the person's: the host pauses for nobody else.
    const stored = deps.settings.get(COMPUTER_PAUSED_KEY);
    this.#paused = stored !== undefined && stored !== null;
    this.#pausedReason = this.#paused ? "user" : null;
  }

  /* ------------------------------------------------------------- the status */

  /** The tools a session is served now: none while off, while the helper is not ok, or when it is not on the console. */
  toolNames(): readonly ComputerToolName[] {
    const handshake = this.#link.handshake;
    if (
      !this.#enabled() ||
      this.#link.standing !== "ok" ||
      handshake === undefined ||
      !handshake.console
    ) {
      return [];
    }
    return COMPUTER_TOOL_NAMES.filter((tool) => {
      const needs = TOOL_CAPABILITY[tool];
      return needs === null || handshake.capabilities[needs];
    });
  }

  /** Whether a session is served the tools at all. */
  offered(): boolean {
    return this.toolNames().length > 0;
  }

  /** Whether the helper's handshake says it can take screenshots. */
  screenshots(): boolean {
    return this.#link.handshake?.capabilities.screenshot === true;
  }

  /**
   * The status, as the settings page and the switches read it, with the proof that counts: the
   * code on the settings page, the same one for as long as this host runs, so a page that read it
   * from the state or from this operation holds the one that counts whoever else asked since.
   *
   * The helper is not started for the status. `helper` says where it stands: `idle` until
   * something needed it in this run of the host, and then what came of the start.
   */
  status(): ComputerUseStatus {
    return {
      helper: this.#link.standing,
      helperVersion: this.#link.handshake?.version ?? null,
      helperProtocol: this.#link.protocol ?? null,
      enabled: this.#enabled(),
      approval: this.#approval(),
      paused: this.#paused,
      pausedReason: this.#paused ? this.#pausedReason : null,
      permissions:
        this.#permissions === undefined
          ? null
          : {
              accessibility: this.#permissions.accessibility,
              screenRecording: this.#permissions.screenRecording,
            },
      screenRecordingExpired:
        this.#permissions?.screenRecordingExpired === true,
      problem: this.#problem(),
      proofCode: this.#settingsProof(),
    };
  }

  /** The first thing in the way, in order; null when an agent could be let loose. */
  #problem(): ComputerUseProblem | null {
    const standing = this.#link.standing;
    if (standing === "missing") {
      return "helper_missing";
    }
    if (standing === "mismatch") {
      return "helper_mismatch";
    }
    // One that would not start stands in the way; one not started yet is nothing wrong, and its
    // permissions are not known until it answers.
    if (standing === "error") {
      return "helper_error";
    }
    const permissions = this.#permissions;
    if (permissions === undefined) {
      return null;
    }
    if (!permissions.accessibility) {
      return "accessibility_missing";
    }
    if (permissions.screenRecordingExpired) {
      return "screen_recording_expired";
    }
    if (!permissions.screenRecording) {
      return "screen_recording_missing";
    }
    return null;
  }

  /** The code on the settings page: made the first time it is asked for, and kept from then on. */
  #settingsProof(): string {
    this.#proof ??= this.#newProof();
    return this.#proof;
  }

  /** A code of four digits, for a card or the page. */
  #newProof(): string {
    return String(randomInt(0, 10_000)).padStart(4, "0");
  }

  #requireProof(proof: string | undefined): void {
    if (proof === undefined || proof.trim() === "") {
      throw new Refusal(
        "proof_required",
        "Type the four-digit code shown on the Computer Use page.",
      );
    }
    if (proof.trim() !== this.#proof) {
      throw new Refusal(
        "proof_wrong",
        "That is not the code shown on the Computer Use page. Read it again and retry.",
      );
    }
  }

  /* --------------------------------------------------------------- the apps */

  /** The allow list, as the page lists it; empty when it cannot be read. */
  apps(): ComputerUseApp[] {
    return parseAppsSetting(this.#deps.settings.get(COMPUTER_APPS_KEY)) ?? [];
  }

  /** The allow list as the gate reads it: empty, and said, when it cannot be read. */
  #allowedApps(): ComputerUseApp[] {
    const apps = parseAppsSetting(this.#deps.settings.get(COMPUTER_APPS_KEY));
    if (apps === undefined) {
      this.#deps.warn(
        "[computer-use] the allow list is not what this host writes; no app is allowed until it is saved again",
      );
    }
    return apps ?? [];
  }

  #isAllowed(target: ApprovalTarget): ComputerUseApp | undefined {
    return this.#allowedApps().find(
      (app) =>
        app.bundleId === target.bundleId &&
        signerOf(app.signer) === target.signer,
    );
  }

  /**
   * "一直允许": the app goes on the list, bound to its signer. An allowance made by bundle id
   * alone (`launch`, before the app ran and its signer could be read) is taken off when one bound
   * to the signer is given: the app is on the list once, under the tighter rule.
   */
  allowApp(target: ApprovalTarget, appName: string): void {
    const apps = this.#allowedApps().filter((app) => {
      if (app.bundleId !== target.bundleId) {
        return true;
      }
      if (target.signer !== null && signerOf(app.signer) === null) {
        return false;
      }
      return signerOf(app.signer) !== target.signer;
    });
    const app: ComputerUseApp = {
      bundleId: target.bundleId,
      appName,
      approvedAt: this.#now(),
      lastUsedAt: null,
      useCount: 0,
    };
    apps.push(target.signer === null ? app : { ...app, signer: target.signer });
    this.#saveApps(apps);
  }

  /** Take an app off the list, every signer of it; its grants for a turn go too. */
  revokeApp(bundleId: string): void {
    this.#saveApps(
      this.#allowedApps().filter((app) => app.bundleId !== bundleId),
    );
    this.#approvals.forgetGrants(bundleId);
  }

  #saveApps(apps: readonly ComputerUseApp[]): void {
    this.#deps.settings.set(COMPUTER_APPS_KEY, apps);
    this.#deps.changed();
  }

  /** An allowed app was used: what the page says of it. */
  #noteUse(
    target: ApprovalTarget & { readonly byBundle?: boolean | undefined },
  ): void {
    // The list as read is a copy of its own, so its rows may be written in place.
    const apps = this.#allowedApps();
    for (const one of apps) {
      if (
        one.bundleId === target.bundleId &&
        (target.byBundle === true || signerOf(one.signer) === target.signer)
      ) {
        one.lastUsedAt = this.#now();
        one.useCount += 1;
      }
    }
    this.#saveApps(apps);
  }

  /* ----------------------------------------------------------------- gates */

  #enabled(): boolean {
    return this.#deps.settings.get(COMPUTER_ENABLED_KEY) === true;
  }

  #approval(): ComputerUseApproval {
    return this.#deps.settings.get(COMPUTER_APPROVAL_KEY) === "auto"
      ? "auto"
      : "ask";
  }

  /** The first gate: the switch, the pause, the platform. Null when the call may go on. */
  gate(): CallRefusal | null {
    const code = this.#firstGate();
    return code === null
      ? null
      : {
          kind: "refused",
          code,
          message: adviceFor(code),
          advice: adviceFor(code),
        };
  }

  /** The first gate that is shut, in order; null when none is. */
  #firstGate(): "computer_disabled" | "paused" | "unsupported_platform" | null {
    if (!this.#enabled()) {
      return "computer_disabled";
    }
    if (this.#paused) {
      return "paused";
    }
    return this.#platform === "darwin" ? null : "unsupported_platform";
  }

  /* --------------------------------------------------------------- the ops */

  setEnabled(input: {
    enabled: boolean;
    proof?: string | undefined;
  }): ComputerUseStatus {
    if (input.enabled && !this.#enabled()) {
      this.#requireProof(input.proof);
    }
    this.#deps.settings.set(COMPUTER_ENABLED_KEY, input.enabled);
    this.#deps.changed();
    return this.status();
  }

  setApproval(input: {
    approval: ComputerUseApproval;
    proof?: string | undefined;
  }): ComputerUseStatus {
    if (!isApproval(input.approval)) {
      throw new Refusal("invalid_args", "approval is ask or auto");
    }
    if (input.approval === "auto" && this.#approval() !== "auto") {
      this.#requireProof(input.proof);
    }
    this.#deps.settings.set(COMPUTER_APPROVAL_KEY, input.approval);
    this.#deps.changed();
    return this.status();
  }

  /**
   * Pause, which only a person does. There is no reason for a session's: a session that stopped
   * makes no calls, and pausing on its behalf would stop every other session's too. `reason` can
   * only ever be `user`; a caller that sends another is refused, as one from before this was so.
   */
  async pause(
    input: { reason?: ComputerPauseReason | undefined } = {},
  ): Promise<ComputerUseStatus> {
    const reason: unknown = input.reason ?? "user";
    if (reason !== "user") {
      throw new Refusal(
        "invalid_args",
        "computerUse.pause takes reason user; nothing pauses for a session",
      );
    }
    this.#paused = true;
    this.#pausedReason = "user";
    this.#deps.settings.set(COMPUTER_PAUSED_KEY, { reason: "user" });
    await this.#tellHelper("pause", { reason: "user" });
    this.#deps.changed();
    return this.status();
  }

  async resume(input: {
    proof?: string | undefined;
  }): Promise<ComputerUseStatus> {
    this.#requireProof(input.proof);
    this.#paused = false;
    this.#pausedReason = null;
    this.#deps.settings.set(COMPUTER_PAUSED_KEY, null);
    await this.#tellHelper("resume", {});
    this.#deps.changed();
    return this.status();
  }

  async requestPermission(input: {
    kind: "accessibility" | "screenRecording";
  }): Promise<ComputerUseStatus> {
    this.#permissions = await this.#askPermission(input.kind);
    this.#deps.changed();
    return this.status();
  }

  /** Ask the helper for a permission; what it refuses comes as its code, for a page that words it. */
  async #askPermission(
    kind: "accessibility" | "screenRecording",
  ): Promise<HelperPermissions> {
    try {
      // The helper answers the permissions under their own key here, not flat as in its handshake.
      const permissions = await this.#link.request(
        "requestPermission",
        { kind },
        parsePermissionResult,
      );
      return permissions;
    } catch (error) {
      // A helper that is not there is one too.
      const refusal = refusalOf(error);
      throw new Refusal(refusal.code, refusal.message);
    }
  }

  /**
   * Tell the helper what the host decided, as it stands: it is not started for a word. The
   * host's own state stands whether or not it heard, and a helper that is started later is told
   * at its handshake (`onHandshake`).
   */
  async #tellHelper(
    method: "pause" | "resume",
    params: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.#link.tell(method, params);
    } catch (error) {
      const refusal = refusalOf(error);
      // Nothing connected is the common case, now that the helper is started only when needed.
      if (refusal.code !== "helper_gone") {
        this.#deps.warn(
          `[computer-use] the helper could not be told to ${method}: ${refusal.code}`,
        );
      }
    }
  }

  /* ------------------------------------------------------------- a session */

  /**
   * Bind a session: its calls go through the gate with its own name and turn. `chat` says
   * which chat the turn is in now, for a project's shared session speaks in more than one.
   */
  session(
    binding: SessionBinding,
    turnId: () => string | undefined,
    chat: () => string | null,
  ): ComputerSession {
    return new ComputerSession(this, binding, turnId, chat);
  }

  /** Ask the helper who a target is; a refusal is the helper's own, passed on. */
  async resolve(
    clientId: string,
    target: HelperTarget,
  ): Promise<{ kind: "identity"; identity: TargetIdentity } | CallRefusal> {
    try {
      const identity = await this.#link.request(
        "resolve",
        { clientId, target },
        parseIdentity,
      );
      return { kind: "identity", identity };
    } catch (error) {
      return refusalOf(error);
    }
  }

  async call<T>(
    method: HelperMethod,
    params: Record<string, unknown>,
    parse: (value: unknown) => T | undefined,
  ): Promise<T> {
    const value = await this.#link.request(method, params, parse);
    return value;
  }

  /**
   * The approval gate for a target: allowed, or the question put to the person. An app allowed
   * by bundle id alone (`launch`, before the app runs) matches any signer on the list.
   */
  async approved(
    binding: AskSource,
    target: ApprovalTarget & {
      readonly name?: string | undefined;
      readonly byBundle?: boolean | undefined;
    },
    tool: ComputerToolName,
    turnId: string | undefined,
  ): Promise<true | InteractionView> {
    if (this.#approval() === "auto") {
      return true;
    }
    const allowed =
      target.byBundle === true
        ? this.#allowedApps().some((app) => app.bundleId === target.bundleId)
        : this.#isAllowed(target) !== undefined;
    if (allowed) {
      this.#noteUse(target);
      return true;
    }
    if (
      this.#approvals.granted(
        binding,
        { bundleId: target.bundleId, signer: target.signer },
        turnId,
      )
    ) {
      return true;
    }
    const ask = {
      appName: target.name ?? target.bundleId,
      bundleId: target.bundleId,
      tool,
    };
    const view = await this.#approvals.request({
      source: binding,
      ask: target.signer === null ? ask : { ...ask, signer: target.signer },
    });
    this.#deps.changed();
    return view;
  }

  /** The questions put to people, for the inbox and the task board. */
  get approvals(): Approvals {
    return this.#approvals;
  }

  /** The record of actions sent, which each action is written to before it goes. */
  intents(): Intents {
    return this.#intents;
  }

  /* ---------------------------------------------------------- its lifetime */

  /** Whether this install has a helper at all: the operations that need one are declared on it, before anything is started. */
  hasHelper(): boolean {
    return this.#link.standing !== "missing";
  }

  /**
   * Whether a session that may use it would be served the tools now, asked of nothing: the
   * switch is on, the host is a Mac, and a helper is to be had, one not started yet included.
   * What such a one would say of the console and its capabilities is not known, so that is
   * taken as yes.
   */
  wouldServe(): boolean {
    if (!this.#enabled() || this.#platform !== "darwin") {
      return false;
    }
    const standing = this.#link.standing;
    return standing === "ok"
      ? this.offered()
      : standing === "idle" || standing === "error";
  }

  /**
   * The handshake a session waits for before it is served the tools: the helper is started when
   * none is at the other end, bounded by the connect time. Nothing is started while the switch
   * is off or the host is not on a Mac, for no session is served the tools then. False is what
   * a helper that is missing, will not come, or speaks another protocol comes to.
   */
  async connect(): Promise<boolean> {
    if (this.#platform !== "darwin" || !this.#enabled()) {
      return false;
    }
    try {
      await this.#link.ensure();
      return this.#link.standing === "ok";
    } catch {
      // Said by the link when it failed; the status shows the standing.
      return false;
    }
  }

  /**
   * Start the helper in the background when it has not been started in this run of the host, or
   * failed to start: a person asking for the status is one who needs it, for what is said of
   * the permissions is the helper's to say. One that is ok, missing, or of another protocol is
   * left alone.
   */
  wake(): void {
    const standing = this.#link.standing;
    if (
      this.#platform !== "darwin" ||
      (standing !== "idle" && standing !== "error")
    ) {
      return;
    }
    void this.#startAgain();
  }

  async #startAgain(): Promise<void> {
    try {
      await this.#link.ensure();
    } catch {
      // Said by the link when it failed; the page shows the standing.
    }
  }

  /** Stop the helper before the host goes. */
  async dispose(): Promise<void> {
    await this.#link.stop();
  }
}
