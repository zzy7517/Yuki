/**
 * A session's calls through the gate (`ComputerSession.run`): the gate's order is here, from the
 * switch to the helper, with the question put to a person in the middle and the record of actions
 * sent before anything goes. What decides is `index.ts`; this is one session's road through it.
 */
import type { ComputerUse } from "./index";
import { signerOf, type ApprovalTarget } from "./approvals";
import { blockedBundle } from "./blocked";
import {
  forbidden,
  intentKey,
  refusalOf,
  type CallRefusal,
  type RunResult,
  type RunSpec,
  type SessionBinding,
} from "./calls";
import {
  type Expect,
  expectOf,
  HelperFailureError,
  type HelperTarget,
  parseState,
  type StateResult,
} from "./protocol";

/** A session's calls through the gate. */
export class ComputerSession {
  readonly #computer: ComputerUse;
  #binding: SessionBinding;
  readonly #turnId: () => string | undefined;
  readonly #chat: () => string | null;

  constructor(
    computer: ComputerUse,
    binding: SessionBinding,
    turnId: () => string | undefined,
    chat: () => string | null,
  ) {
    this.#computer = computer;
    this.#binding = binding;
    this.#turnId = turnId;
    this.#chat = chat;
  }

  async run<T>(spec: RunSpec<T>): Promise<RunResult<T>> {
    // The chat a question goes to is the one the turn is in now.
    const chat = this.#chat();
    if (chat !== null && chat !== this.#binding.conversationId) {
      this.#binding = { ...this.#binding, conversationId: chat };
    }
    const gate = this.#computer.gate();
    if (gate !== null) {
      return gate;
    }
    let expect: Expect | null = null;
    if (spec.target !== undefined) {
      const resolved = await this.#resolveTarget(spec);
      if (resolved.kind !== "target") {
        return resolved;
      }
      const approved = await this.#computer.approved(
        this.#binding,
        resolved.target,
        spec.tool,
        this.#turnId(),
      );
      if (approved !== true) {
        return { kind: "awaiting_approval", view: approved };
      }
      expect = resolved.expect;
    }
    let actionId: string | null = null;
    let replayed = false;
    let key = "";
    if (spec.action) {
      key = intentKey(this.#binding.sessionId, spec.tool, spec.args);
      try {
        const intent = this.#computer.intents().begin(key);
        actionId = intent.actionId;
        replayed = intent.replayed;
      } catch (error) {
        return refusalOf(error);
      }
    }
    const { method, params } = spec.send({
      clientId: this.#binding.clientId,
      actionId,
      expect,
    });
    try {
      const value = await this.#computer.call(method, params, spec.parse);
      if (actionId !== null) {
        this.#computer.intents().complete(key, actionId);
      }
      return { kind: "done", value, replayed };
    } catch (error) {
      // A reply the helper gave that says what became of the action ends the intent, its refusal
      // included. A silence leaves it open, and so does an answer of no shape the host can read:
      // the helper journals an action as done before it answers, so that action may have landed,
      // and a replay under the same id is the helper's log to settle, never a second performance.
      if (actionId !== null && settled(error)) {
        this.#computer.intents().complete(key, actionId);
      }
      return refusalOf(error);
    }
  }

  /**
   * A read of the target after an action, for the picture the tool brings back. It goes past
   * the gate: the app was allowed in the call this follows. A failure is told, not thrown.
   */
  async after(
    target: HelperTarget,
    screenshot: boolean,
  ): Promise<{ readonly state: StateResult } | CallRefusal> {
    try {
      const state = await this.#computer.call(
        "state",
        {
          clientId: this.#binding.clientId,
          target,
          depth: 6,
          interactiveOnly: true,
          screenshot,
          maxWidth: 1280,
          full: false,
        },
        parseState,
      );
      return { state };
    } catch (error) {
      return refusalOf(error);
    }
  }

  /**
   * Who the target is and whether the host will have it. `launch` may name an app that is not
   * running: then there is nothing to resolve, and it is checked by bundle id alone.
   */
  async #resolveTarget(spec: {
    readonly target?: HelperTarget | undefined;
    readonly byBundleOnly?: boolean | undefined;
  }): Promise<
    | {
        readonly kind: "target";
        readonly expect: Expect | null;
        readonly target: ApprovalTarget & {
          name?: string | undefined;
          byBundle?: boolean | undefined;
        };
      }
    | CallRefusal
  > {
    const target = spec.target;
    if (target === undefined) {
      return forbidden("unknown");
    }
    const resolved = await this.#computer.resolve(
      this.#binding.clientId,
      target,
    );
    if (resolved.kind === "identity") {
      const why = blockedBundle(resolved.identity.bundleId);
      if (why !== null) {
        return forbidden(why);
      }
      return {
        kind: "target",
        expect: expectOf(resolved.identity),
        target: {
          bundleId: resolved.identity.bundleId,
          signer: signerOf(resolved.identity.signer),
          name: resolved.identity.name,
        },
      };
    }
    if (spec.byBundleOnly !== true || resolved.code !== "app_not_found") {
      return resolved;
    }
    const bundleId = target.bundleId;
    if (bundleId === undefined) {
      return resolved;
    }
    const why = blockedBundle(bundleId);
    return why === null
      ? {
          kind: "target",
          expect: null,
          target: { bundleId, signer: null, byBundle: true },
        }
      : forbidden(why);
  }
}

/**
 * Whether the helper said what became of the action (it went through, or it refused it), which is
 * what ends the intent. A silence (`helper_gone`, `helper_timeout`, `helper_stopped`) and an
 * answer of no shape the host can read are both "not known", and leave it open for a replay.
 */
function settled(error: unknown): boolean {
  return error instanceof HelperFailureError;
}
