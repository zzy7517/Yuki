/** Probe Cursor through the host login. Session-specific HOME is only for turns. */
import { TimedCache } from "./timed-cache";
import { runBoundedProcess } from "./process";
import {
  type AvailableInstallation,
  type InstallationSnapshot,
  type ListModelsResult,
} from "@botiverse/oar";
import {
  projectCursorModels,
  resolveCursorModelId,
  type CursorListedModel,
} from "./cursor-models";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";

export const CURSOR_COMMAND = "cursor-agent";
const VERSION_MS = 10_000;
const MODELS_MS = 30_000;
const CREATE_CHAT_MS = 20_000;
const OUTPUT_CAP = 1024 * 1024;
export async function installation(): Promise<InstallationSnapshot> {
  const command = findCommand(process.env);
  if (command === undefined) {
    return { kind: "not_found" };
  }
  const version = await readVersion(command);
  return {
    kind: "available",
    via: "executable",
    command,
    ...(version === undefined ? {} : { version }),
  };
}

class CursorSignInRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CursorSignInRequiredError";
  }
}

// Explicit listings start a fresh generation. Session opens join or reuse only that generation.
const modelsCache = new TimedCache<string, CursorListedModel[]>();

export async function listModels(
  found: AvailableInstallation,
): Promise<ListModelsResult> {
  try {
    return {
      kind: "ok",
      models: projectCursorModels(await rawModels(found, true)),
    };
  } catch (error) {
    if (error instanceof CursorSignInRequiredError) {
      return { kind: "unauthenticated", detail: error.message };
    }
    throw error;
  }
}

async function rawModels(
  found: AvailableInstallation,
  fresh = false,
): Promise<CursorListedModel[]> {
  const command = executable(found);
  const key = JSON.stringify([
    command,
    process.env.HOME,
    process.env.USERPROFILE,
    process.env.XDG_CONFIG_HOME,
  ]);
  const models = await modelsCache.get(
    key,
    async () => {
      const result = await capture(command, ["models"], {
        timeoutMs: MODELS_MS,
      });
      const text = [result.stdout, result.stderr].join("\n").trim();
      if (/not logged in|login required|please log in|sign in/iu.test(text)) {
        throw new CursorSignInRequiredError(text);
      }
      if (result.code !== 0) {
        throw new Error(
          text || `${CURSOR_COMMAND} models exited ${result.code}`,
        );
      }
      return parseModels(result.stdout);
    },
    fresh,
  );
  return models;
}

/**
 * The `--model` id Cursor takes: a family plus effort becomes the variant id
 * (effort hangs on the model in the picker); a lone id is left alone.
 */
export async function modelForSession(
  found: AvailableInstallation,
  model: string | undefined,
  effort: string | undefined,
): Promise<string | undefined> {
  if (model === undefined || model === "") {
    if (effort !== undefined) {
      throw new Error(
        `Cursor CLI needs a model before it can take effort ${effort}`,
      );
    }
    return undefined;
  }
  if (effort === undefined) {
    // Still fold a family onto its default variant: `--model grok-4.7` is not
    // one of Cursor's ids when the list only has `grok-4.7-medium`, …
    try {
      return resolveCursorModelId(await rawModels(found), model);
    } catch {
      // Listing failed: send the id as asked and let Cursor refuse if it must.
      return model;
    }
  }
  return resolveCursorModelId(await rawModels(found), model, effort);
}

/**
 * A chat id from the CLI. It runs with this host's own environment, not the session's: under a
 * temporary HOME `create-chat` prints the id and then keeps running, and the capture would wait
 * for an exit that never comes. The id is the account's, and a turn under the session's HOME
 * resumes it (measured: 2.5 s against the 2026.11 build, temp HOME: never).
 */
export async function createChat(
  command: string,
  cwd: string,
): Promise<string> {
  const result = await capture(command, ["create-chat"], {
    cwd,
    timeoutMs: CREATE_CHAT_MS,
  });
  const id = result.stdout.trim().split(/\r?\n/u).at(-1)?.trim() ?? "";
  if (result.code !== 0 || id === "") {
    throw new Error(
      result.stderr.trim() ||
        result.stdout.trim() ||
        `${CURSOR_COMMAND} create-chat exited ${result.code}`,
    );
  }
  return id;
}

function findCommand(env: NodeJS.ProcessEnv): string | undefined {
  const path = env.PATH ?? "";
  const names =
    process.platform === "win32"
      ? [`${CURSOR_COMMAND}.cmd`, `${CURSOR_COMMAND}.exe`, CURSOR_COMMAND]
      : [CURSOR_COMMAND];
  for (const dir of path.split(delimiter)) {
    if (dir === "") {
      continue;
    }
    for (const name of names) {
      const candidate = join(dir, name);
      if (!existsSync(candidate)) {
        continue;
      }
      return candidate;
    }
  }
  return undefined;
}

async function readVersion(command: string): Promise<string | undefined> {
  const result = await capture(command, ["--version"], {
    timeoutMs: VERSION_MS,
  });
  if (result.code !== 0) {
    throw new Error(
      result.stderr.trim() ||
        result.stdout.trim() ||
        `${CURSOR_COMMAND} --version exited ${result.code}`,
    );
  }
  const line = result.stdout
    .trim()
    .split(/\r?\n/u)
    .find((item) => item.trim() !== "");
  return line?.trim();
}

async function capture(
  command: string,
  args: readonly string[],
  options: { cwd?: string; timeoutMs: number },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  // A UTF-16 code unit needs at most three UTF-8 bytes. Bound both streams before
  // decoding and retain Cursor's previous limit for the resulting strings.
  const result = await runBoundedProcess(command, args, {
    cwd: options.cwd,
    limitMs: options.timeoutMs,
    maxStdout: OUTPUT_CAP * 3,
    maxStderr: OUTPUT_CAP * 3,
    killOnMaxStderr: true,
    settleOnTimeout: true,
  });
  const label = [CURSOR_COMMAND, args[0]].join(" ");
  if (result.timedOut) {
    throw new Error(`${label} timed out`);
  }
  if (
    result.tooMuch ||
    result.stdout.length > OUTPUT_CAP ||
    result.stderr.length > OUTPUT_CAP
  ) {
    throw new Error(`${label} wrote too much`);
  }
  if (result.missing) {
    throw new Error(result.errorMessage ?? `${label} unavailable`);
  }
  return result;
}

const COLOR_SEQUENCE = new RegExp(
  String.raw`${String.fromCodePoint(27)}\[[0-9;]*m`,
  "gu",
);

function parseModels(output: string): CursorListedModel[] {
  const models: CursorListedModel[] = [];
  for (const raw of output.replaceAll(COLOR_SEQUENCE, "").split(/\r?\n/u)) {
    const line = raw.trim();
    if (
      line === "" ||
      /^available models$/iu.test(line) ||
      /^tip:/iu.test(line)
    ) {
      continue;
    }
    if (
      /^no models available/iu.test(line) ||
      /^failed to load models:/iu.test(line)
    ) {
      continue;
    }
    let text = line;
    const marker = /\s+\(([^)]+)\)$/u.exec(text);
    const marks =
      marker?.[1]?.split(",").map((part) => part.trim().toLowerCase()) ?? [];
    if (
      marks.length > 0 &&
      marks.every((part) => part === "current" || part === "default")
    ) {
      text = text.slice(0, marker?.index ?? text.length).trim();
    }
    const match = /^(\S+)(?:\s+-\s+(.+))?$/u.exec(text);
    const id = match?.[1]?.trim();
    if (id === undefined || id === "" || id.startsWith("-")) {
      continue;
    }
    // Cursor sometimes pads Fast names with zero-width spaces; strip them so
    // effort words still match when folding families (magpie does the same).
    const name = ((match?.[2]?.trim() ?? "") || id)
      .replaceAll("​", "")
      .split(/\s+/u)
      .filter(Boolean)
      .join(" ");
    models.push({
      id,
      name,
      ...(marks.includes("default") ? { default: true } : {}),
    });
  }
  return models;
}

export function executable(found: AvailableInstallation): string {
  if (found.via !== "executable") {
    throw new Error("Cursor CLI runs the cursor-agent executable");
  }
  return found.command;
}
