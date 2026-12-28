/**
 * A call through the gate, as every side of it sees it: the tools' names and what each needs of
 * the helper (`COMPUTER_TOOL_NAMES`), what a tool hands the gate (`RunSpec`) and what it gets
 * back (`RunResult`), what any error is to the model (`refusalOf`, with a sentence of advice for
 * each code), and the host's own refusal of a target on the forbidden list. Shared by the service
 * that decides (`index.ts`), the session's road through it (`session.ts`) and the tools' faces
 * (`mcp/computer.ts`).
 */
import { createHash } from "node:crypto";
import type { InteractionView } from "@yuki/client-contracts";
import type { BlockedReason } from "./blocked";
import type { AskSource } from "./approvals";
import {
  type Expect,
  HelperFailureError,
  type HelperCapabilities,
  type HelperMethod,
  type HelperTarget,
} from "./protocol";
import { Refusal } from "@yuki/host-core/wire";

/** The tools of the `yuki-computer` server, by name. */
export const COMPUTER_TOOL_NAMES = [
  "computer_apps",
  "computer_state",
  "computer_launch",
  "computer_click",
  "computer_type",
  "computer_key",
  "computer_scroll",
  "computer_set",
] as const;
export type ComputerToolName = (typeof COMPUTER_TOOL_NAMES)[number];

/** What a tool needs the helper to be able to do; null for one that needs nothing special. */
export const TOOL_CAPABILITY: Readonly<
  Record<ComputerToolName, keyof HelperCapabilities | null>
> = {
  computer_apps: null,
  computer_state: "elements",
  computer_launch: "launch",
  computer_click: "axActions",
  computer_type: "axActions",
  computer_key: "axActions",
  computer_scroll: "axActions",
  computer_set: "axActions",
};

/** A session as its tool server is bound: who the helper hears, and who asks a person. */
export interface SessionBinding extends AskSource {
  /** What the helper keeps its state under: the host's, from the session, never the model's. */
  readonly clientId: string;
}

/** One call through the gate. `send` builds the request once the gate has had its say. */
export interface RunSpec<T> {
  readonly tool: ComputerToolName;
  /** The app the call names, when it names one. */
  readonly target?: HelperTarget | undefined;
  /** `launch` names an app that may not be running: by bundle id alone when `resolve` cannot find it. */
  readonly byBundleOnly?: boolean | undefined;
  /** Whether the call does something to an app: it goes under an action id. */
  readonly action: boolean;
  /** The arguments as validated, which is what a replay is recognised by. */
  readonly args: Readonly<Record<string, unknown>>;
  readonly send: (ctx: {
    readonly clientId: string;
    readonly actionId: string | null;
    readonly expect: Expect | null;
  }) => {
    readonly method: HelperMethod;
    readonly params: Record<string, unknown>;
  };
  readonly parse: (value: unknown) => T | undefined;
}

/** What came back from a call: the helper's answer, a refusal, or the question put to the user. */
export type RunResult<T> =
  | CallRefusal
  | { readonly kind: "awaiting_approval"; readonly view: InteractionView }
  | {
      readonly kind: "done";
      readonly value: T;
      /** The same call was sent before and not heard back: the helper's log answered this one. */
      readonly replayed: boolean;
    };

/** The key a replay is recognised by: the session, the tool, and the arguments as validated. */
export function intentKey(
  sessionId: string,
  tool: string,
  args: Readonly<Record<string, unknown>>,
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify(args))
    .digest("hex");
  return `${sessionId}\0${tool}\0${digest}`;
}

/** Why a call stopped: the code, the words that came with it, and a sentence for the model. */
export interface CallRefusal {
  readonly kind: "refused";
  readonly code: string;
  /** The helper's own words, or the host's. */
  readonly message: string;
  /** What the model is to do with it. */
  readonly advice: string;
  /** The helper's hint, when it gave one. */
  readonly hint?: string | undefined;
}
const FORBIDDEN: Readonly<Record<BlockedReason | "unknown", string>> = {
  system_settings: "System Settings",
  lock_screen: "the lock screen",
  authorization_dialog: "an authorization dialog",
  keychain: "the keychain",
  password_manager: "a password manager",
  dock: "the Dock",
  launchpad: "Launchpad",
  notification_center: "Notification Center",
  control_center: "Control Center",
  spotlight: "Spotlight",
  screen_saver: "the screen saver",
  yuki: "Yuki itself",
  helper: "the helper itself",
  unknown: "an app with no bundle id, which the host cannot name",
};

/** What any error is to the model: the helper's code when it is one, the host's otherwise. */
export function refusalOf(error: unknown): CallRefusal {
  if (error instanceof HelperFailureError) {
    return {
      kind: "refused",
      code: error.code,
      message: error.message,
      advice: adviceFor(error.code),
      ...(error.hint === undefined ? {} : { hint: error.hint }),
    };
  }
  if (error instanceof Refusal) {
    return {
      kind: "refused",
      code: error.problem.code,
      message: error.message,
      advice: adviceFor(error.problem.code),
    };
  }
  return {
    kind: "refused",
    code: "internal",
    message: error instanceof Error ? error.message : String(error),
    advice: adviceFor("internal"),
  };
}

export function forbidden(why: BlockedReason | "unknown"): CallRefusal {
  return {
    kind: "refused",
    code: "forbidden_target",
    message: `That is ${FORBIDDEN[why]}, which is never a target.`,
    advice: adviceFor("forbidden_target"),
  };
}

/** One sentence for the model, for each code the host or the helper answers with. */
const ADVICE: ReadonlyMap<string, string> = new Map([
  [
    "computer_disabled",
    "Computer use is switched off in Yuki's settings. Tell the user; never try to switch it on yourself.",
  ],
  [
    "paused",
    "Computer use is paused by the user. Tell the user; never try to resume it yourself.",
  ],
  [
    "unsupported_platform",
    "This host is not a Mac, so it has no apps to operate. Tell the user.",
  ],
  [
    "not_local_session",
    "This session runs on another machine than the one the helper is on. Tell the user.",
  ],
  [
    "forbidden_target",
    "That app is never a target. Do not look for another way to it; tell the user.",
  ],
  [
    "key_blocked",
    "That chord quits, logs out, locks or shuts down, and is never sent. Do not look for another way to it.",
  ],
  [
    "awaiting_approval",
    "The user was asked to allow this app. Tell them and end your turn: their answer starts your next one. Do not call again until then.",
  ],
  [
    "helper_missing",
    "This Yuki has no Computer Use helper. Tell the user the app needs updating.",
  ],
  [
    "helper_mismatch",
    "The helper speaks a protocol this host cannot talk to. Tell the user the app needs updating.",
  ],
  [
    "intents_unknown",
    "The host could not read its record of actions sent, so nothing more is sent for a minute. Tell the user.",
  ],
  [
    "intents_unwritable",
    "The action could not be recorded before being sent, so it was not sent. Tell the user.",
  ],
  [
    "app_busy",
    "Another session is operating that app. Tell the user; do not retry.",
  ],
  [
    "ref_stale",
    "The element id is no longer valid. Call computer_state again and use an id from that answer.",
  ],
  [
    "ref_not_found",
    "There is no element with that id in the last state. Call computer_state again.",
  ],
  [
    "target_changed",
    "The app or window changed since it was resolved. Call computer_state again and start over.",
  ],
  [
    "stale_screenshot",
    "The window moved or resized since the screenshot. Call computer_state again.",
  ],
  [
    "window_minimized",
    "The window is minimized, and the helper does not restore it. Tell the user; do not retry.",
  ],
  [
    "window_not_found",
    "The app has no window to read. Tell the user; do not retry.",
  ],
  [
    "other_space",
    "The window is on another desktop, in full screen, or its app is hidden. Tell the user; do not retry.",
  ],
  ["screen_locked", "The screen is locked. Tell the user; do not retry."],
  [
    "not_on_console",
    "This session is not the one on the console. Tell the user; do not retry.",
  ],
  [
    "permission_missing",
    "The helper lacks a macOS permission. Tell the user to grant it in Yuki's settings.",
  ],
  [
    "secure_field",
    "That is a password field, which is never read or written. Do not look for another way to it.",
  ],
  [
    "action_unsupported",
    "The element cannot take that action. Tell the user what you could not do.",
  ],
  [
    "duplicate_action",
    "An earlier attempt with these arguments was sent and its result is unknown, so it was not repeated. Tell the user; do not retry.",
  ],
  [
    "app_not_found",
    "That app is not running. Start it with computer_launch, or tell the user.",
  ],
  ["app_not_installed", "That app is not installed. Tell the user."],
  [
    "bad_request",
    "The call's arguments were not what the tool takes. Correct them and call again.",
  ],
  [
    "helper_gone",
    "The helper went away before it answered; nothing was sent again. Tell the user that what you were doing did not go through.",
  ],
  [
    "helper_timeout",
    "The helper did not answer in time. Tell the user; do not repeat the action.",
  ],
  [
    "helper_unreachable",
    "The helper did not answer. Tell the user to check it in Yuki's settings.",
  ],
  [
    "helper_start_failed",
    "The helper could not be started. Tell the user to check it in Yuki's settings.",
  ],
  [
    "helper_unauthorized",
    "The helper refused this host. Tell the user to restart Yuki.",
  ],
  [
    "helper_bad_reply",
    "The helper's answer was not one the host can read, so nothing is known of the action. Tell the user; do not repeat it.",
  ],
  [
    "helper_stopped",
    "The host is stopping, so the helper was not asked. Tell the user.",
  ],
  [
    "internal",
    "Something went wrong inside the host or the helper, and nothing is known of the action. Tell the user; do not repeat it.",
  ],
]);

/** One sentence for the model, for a code; the code itself when there is none. */
export function adviceFor(code: string): string {
  return (
    ADVICE.get(code) ??
    `The call was refused (${code}). Tell the user; do not retry.`
  );
}
