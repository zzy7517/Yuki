/*
 * Asking the user for a word ssh needs: a key's passphrase, an account's password, or what a
 * server asks for its own reasons (a verification code). After orca's connection model (MIT; see
 * VENDORED.md): a sign-in may need a word of the user's, it is asked of them while the connection
 * is being made, one at a time, and it is declined when nobody answers in time (orca's
 * `SSH_CREDENTIAL_TIMEOUT_MS`, two minutes); nothing is kept of it.
 *
 * With the system `ssh` the way to be asked is OpenSSH's askpass (`SSH_ASKPASS`, forced with
 * `SSH_ASKPASS_REQUIRE=force` since OpenSSH 8.4, and before it by a display being named and
 * there being no terminal): ssh runs the helper (`askpass-helper.mjs`, which the host copies into its
 * data directory beside a two-line wrapper) with its question as an argument. The helper brings
 * the question to a Unix socket that the host listens on for that one ssh alone (`open`), and
 * waits there for the word. A socket for each ssh, and the socket's path in ssh's environment
 * (`YUKI_SSH_ASKPASS`), so that a question is known to be its.
 *
 * What a run does with a channel: the clock of the run stops while the word is waited for and
 * starts again after (`clock`), so a command's time is not spent on the user; and when the word
 * is declined ssh is stopped (`declined`), so that it asks for nothing more: a key it could not
 * unlock would be followed by a password it asks for next.
 */
import type { SshCredentialPrompt } from "@eta/client-contracts";
import { randomBytes } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { shellQuote, type AskpassEnv } from "./run";

type PromptKind = SshCredentialPrompt["kind"];

/** The most of a question that is read: ssh's own are short. */
const MAX_QUESTION = 4096;

/**
 * What ssh asked, sorted into `SshCredentialPrompt`'s `kind` and `detail` by OpenSSH's own
 * ways of putting it: a key's passphrase (`Enter passphrase for key '/path': `), an account's
 * password (`user@host's password: `), or what a server asked through the keyboard-interactive
 * way, which ssh prefixes with the account (`(user@host) Verification code: `).
 */
export function sortQuestion(question: string): {
  kind: PromptKind;
  detail: string;
} {
  const key = /^Enter passphrase for key '(.+)': ?$/.exec(question);
  if (key !== null) {
    return { kind: "passphrase", detail: key[1]! };
  }
  const password = /^(\S+)'s password: ?$/.exec(question);
  if (password !== null) {
    return { kind: "password", detail: password[1]! };
  }
  const server = /^\(([^()\s]+)\) (.*?)\s*$/.exec(question);
  if (server !== null) {
    return /password/i.test(server[2]!)
      ? { kind: "password", detail: server[1]! }
      : { kind: "verification", detail: server[2]! };
  }
  // Anything else a server asked, as it put it.
  return { kind: "verification", detail: question.trim() };
}

/** A word ssh is waiting for. */
export interface Word {
  kind: PromptKind;
  detail: string;
  /** What ssh asked, as it put it. */
  question: string;
  /** The word, or null to decline it: either ends the asking. */
  answer(value: string | null): void;
}

/** One ssh's way of asking: what a run is given for it. */
export interface Channel {
  readonly env: AskpassEnv;
  /** The run's clock: it stops while a word is waited for, and starts again after. */
  clock: { stop(): void; start(): void };
  /** The word was declined: ssh is to be stopped. */
  declined: () => void;
  /** ssh asked for a word. */
  onAsk: (word: Word) => void;
  /** The channel is closed: a word still waited for will not be answered through it. */
  onClose?: (() => void) | undefined;
  close(): void;
}

interface AskpassOptions {
  /**
   * The host's private directory under the data directory, where the helper and the sockets go.
   * Undefined when it is not the user's alone: then nothing is asked, and ssh runs in batch
   * mode, as it did when nothing could be asked.
   */
  dir: () => string | undefined;
  /** The helper's source (`askpass-helper.mjs`), copied into the directory. */
  source: URL;
}

export class Askpass {
  /** The wrapper's path once known; null until it is looked for. */
  #helper: string | undefined | null = null;
  readonly #options: AskpassOptions;

  constructor(options: AskpassOptions) {
    this.#options = options;
  }

  /**
   * The wrapper ssh is told to run, made if it is not there or is another's: undefined when it
   * cannot be (no directory of the user's own, or Windows, which has neither the sockets nor
   * the shell).
   */
  helper(): string | undefined {
    // Asked of the directory every time: one that was the user's own may have stopped being so,
    // and nothing of the host's is run from a directory anyone else could write in.
    const dir = this.#options.dir();
    if (dir === undefined || process.platform === "win32") {
      return undefined;
    }
    if (this.#helper !== null) {
      return this.#helper;
    }
    this.#helper = undefined;
    try {
      const script = join(dir, "askpass-helper.mjs");
      const wrapper = join(dir, "askpass");
      // The wrapper names the node that runs the host: a shebang has no room for a long path,
      // and the node on the PATH need not be the one.
      const text = `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`;
      const put = (path: string, content: string, mode: number): void => {
        if (this.#read(path) === content) {
          return;
        }
        const staging = `${path}.new`;
        writeFileSync(staging, content, { mode });
        renameSync(staging, path);
      };
      put(script, readFileSync(this.#options.source, "utf8"), 0o600);
      put(wrapper, text, 0o700);
      this.#helper = wrapper;
    } catch {
      // Not written: nothing is asked.
    }
    return this.#helper;
  }

  /** The file's text, or null when there is none to read. */
  #read(path: string): string | null {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return null;
    }
  }

  /**
   * A channel for one ssh: the helper's path and a socket of its own in ssh's environment.
   * Undefined when nothing can be asked.
   */
  async open(): Promise<Channel | undefined> {
    const helper = this.helper();
    const dir = this.#options.dir();
    if (helper === undefined || dir === undefined) {
      return undefined;
    }
    const socket = join(dir, `ask-${randomBytes(8).toString("hex")}.sock`);
    const channel: Channel & { server?: Server; closed?: boolean } = {
      env: { helper, socket },
      clock: { stop: () => undefined, start: () => undefined },
      declined: () => undefined,
      onAsk: () => undefined,
      close: () => {
        channel.closed = true;
        channel.server?.close();
        rmSync(socket, { force: true });
        channel.onClose?.();
      },
    };
    const server = createServer((client) => this.#serve(channel, client));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, () => {
        server.off("error", reject);
        resolve();
      });
    }).catch(() => undefined);
    // Not listening (the path too long for a socket, or the directory gone): nothing is asked.
    if (server.listening === false) {
      return undefined;
    }
    channel.server = server;
    return channel;
  }

  /** One helper come with a question: it is given to the run, and the word is sent back. */
  #serve(channel: Channel & { closed?: boolean }, client: Socket): void {
    let heard = "";
    let asked = false;
    let settled = false;
    client.setEncoding("utf8");
    client.on("error", () => undefined);
    // ssh went while the word was waited for: its clock is nothing any more.
    client.on("close", () => {
      if (!settled && asked) {
        settled = true;
        channel.clock.start();
      }
    });
    client.on("data", (chunk: string) => {
      heard += chunk;
      const end = heard.indexOf("\n");
      if (end === -1) {
        if (heard.length > MAX_QUESTION) {
          client.destroy();
        }
        return;
      }
      // One question a connection (ssh runs the helper once for each), and none for a channel
      // closed or a connection that asked already.
      if (asked || channel.closed === true) {
        client.destroy();
        return;
      }
      asked = true;
      let question: unknown;
      try {
        question = (JSON.parse(heard.slice(0, end)) as { question?: unknown })
          .question;
      } catch {
        // Not a question.
      }
      if (typeof question !== "string") {
        client.destroy();
        return;
      }
      channel.clock.stop();
      const { kind, detail } = sortQuestion(question);
      channel.onAsk({
        kind,
        detail,
        question,
        answer: (value) => {
          if (settled || channel.closed === true) {
            return;
          }
          settled = true;
          if (value === null || value === "") {
            // Declined: the helper hears nothing and ends, and ssh is stopped by the run.
            client.destroy();
            channel.declined();
            return;
          }
          client.end(`${JSON.stringify({ value })}\n`);
          channel.clock.start();
        },
      });
    });
  }
}
