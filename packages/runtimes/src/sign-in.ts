import { randomUUID } from "node:crypto";
import type {
  ProviderLoginInteraction,
  ProviderLoginPrompt,
} from "@botiverse/oar";
import type { RuntimeAdminResult } from "@yuki/client-contracts";

type Pending = Extract<RuntimeAdminResult, { kind: "pending" }>;

/** One login ticket owns its prompt, cancellation signal, and final result. */
export class SignIn {
  readonly controller = new AbortController();
  readonly ticket = randomUUID();
  #view: Pending = { kind: "pending", ticket: this.ticket };
  #finish: RuntimeAdminResult | undefined;
  #answer: ((text: string) => void) | undefined = undefined;
  get result(): RuntimeAdminResult {
    return this.#finish ?? this.#view;
  }
  finish(value: RuntimeAdminResult): void {
    this.#finish ??= value;
    this.#view = { kind: "pending", ticket: this.ticket };
    this.controller.abort();
  }
  answer(id: string, text: string): RuntimeAdminResult {
    const ask = this.#view.prompt;
    if (
      !ask ||
      ask.id !== id ||
      !this.#answer ||
      (ask.options && !ask.options.some((o) => o.id === text))
    ) {
      return { kind: "failed", reason: "stale_prompt" };
    }
    this.#answer(text);
    return this.result;
  }
  readonly interaction: ProviderLoginInteraction = {
    signal: this.controller.signal,
    onEvent: (event) => {
      if (this.#finish) {
        return;
      }
      if (event.kind === "info") {
        if (this.#view.code !== undefined && this.#view.code !== "") {
          this.#view = { ...this.#view, instructions: event.message };
        }
        return;
      }
      const url = event.kind === "auth_url" ? event.url : event.verificationUri;
      if (!/^https?:\/\//iu.test(url)) {
        return;
      }
      const code = event.kind === "device_code" ? event.userCode : undefined;
      const instructions =
        event.kind === "auth_url" ? event.instructions : undefined;
      const prompt = this.#view.prompt;
      this.#view = {
        kind: "pending",
        ticket: this.ticket,
        url,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(instructions !== undefined ? { instructions } : {}),
      };
    },
    prompt: async (ask: ProviderLoginPrompt) => {
      const answer = await new Promise<string>((resolve, reject) => {
        const signal = ask.signal
          ? AbortSignal.any([ask.signal, this.controller.signal])
          : this.controller.signal;
        if (signal.aborted || this.#answer) {
          reject(new Error("Login cancelled"));
          return;
        }
        this.#view = {
          ...this.#view,
          prompt: {
            id: randomUUID(),
            kind: ask.kind,
            message: ask.message,
            ...(ask.kind === "select"
              ? { options: ask.options.map(({ id, label }) => ({ id, label })) }
              : {}),
          },
        };
        const clear = (): void => {
          signal.removeEventListener("abort", abort);
          this.#answer = undefined;
          delete this.#view.prompt;
        };
        const abort = (): void => {
          clear();
          reject(new Error("Login cancelled"));
        };
        signal.addEventListener("abort", abort, { once: true });
        this.#answer = (text): void => {
          clear();
          resolve(text);
        };
      });
      return answer;
    },
  };
}
