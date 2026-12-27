import type { SessionOptions } from "@botiverse/oar";
import {
  isIsolatedProfileRuntime,
  type RustSessionActivation,
} from "@yuki/client-contracts";
import { isRecord } from "@yuki/json";
import { ErrorCode, type RemoteProfileRef } from "@yuki/remote-protocol";
import { layerfsSessionEnv } from "@yuki/reposcan";
import {
  applyProfileEnvOverlay,
  ProfileRemovedError,
  ProfileStorageError,
  type ProfileEnvOverlay,
} from "@yuki/runtimes";
import {
  resolveRustSessionEnv,
  rustAccelerationPromptNote,
} from "../rust-acceleration";
import { badRequest, Refused } from "./errors";
import { parseRemoteProfileRef } from "./rpc";
import type { SessionPreparation, Refusals } from "./session-capabilities";

async function prepareProfile(
  { machine: { services }, params: { runtimeId } }: SessionPreparation,
  requestedProfile: RemoteProfileRef | undefined,
  refused: Refusals,
): Promise<ProfileEnvOverlay | undefined> {
  if (requestedProfile === undefined) {
    return undefined;
  }
  if (!isIsolatedProfileRuntime(runtimeId)) {
    throw badRequest(
      `Runtime ${runtimeId} does not support isolated account profiles`,
    );
  }
  if (refused.env !== undefined) {
    throw new Refused(
      ErrorCode.runtime_error,
      `Runtime ${runtimeId} cannot isolate account profile environment (${refused.env})`,
    );
  }
  try {
    const prepared = await services.profiles.prepare(
      runtimeId,
      requestedProfile.id,
      { sharedHostAssets: requestedProfile.sharedHostAssets === true },
    );
    return prepared.env;
  } catch (error) {
    if (
      error instanceof ProfileStorageError ||
      error instanceof ProfileRemovedError
    ) {
      throw new Refused(ErrorCode.runtime_error, error.message);
    }
    throw error;
  }
}

const rustAccelerationOf = (
  raw: unknown,
): { enabled?: boolean; includePromptHint?: boolean } | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw badRequest("rustAcceleration must be an object");
  }
  const value = raw;
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    throw badRequest("rustAcceleration.enabled must be a boolean");
  }
  if (
    value.includePromptHint !== undefined &&
    typeof value.includePromptHint !== "boolean"
  ) {
    throw badRequest("rustAcceleration.includePromptHint must be a boolean");
  }
  return {
    ...(value.enabled === undefined ? {} : { enabled: value.enabled }),
    ...(value.includePromptHint === undefined
      ? {}
      : { includePromptHint: value.includePromptHint }),
  };
};

interface RustOptions {
  activation: RustSessionActivation;
  env?: SessionOptions["env"];
  note?: string;
}

async function rustOptions(
  { instance: { at }, machine: { services }, params }: SessionPreparation,
  refused: Refusals,
): Promise<RustOptions> {
  const request = rustAccelerationOf(params.rustAcceleration);
  if (request?.enabled !== true) {
    return { activation: { status: "off" } };
  }
  if (refused.env !== undefined) {
    return {
      activation: { status: "runtime_unsupported", reason: refused.env },
    };
  }
  const resolved = await resolveRustSessionEnv({
    toolRoot: at.rustCargoFork,
    env: services.env,
  });
  if (!resolved.ok) {
    return { activation: { status: "missing", reason: resolved.reason } };
  }
  const hint =
    request.includePromptHint !== false &&
    refused.appendSystemPrompt === undefined &&
    (resolved.pathShadowed || params.runtimeId === "codex");
  return {
    activation: {
      status: "active",
      version: resolved.version,
      binaryPath: resolved.binaryPath,
      pathShadowed: resolved.pathShadowed,
      loginShellCargoPath: resolved.loginShellCargoPath,
    },
    env: resolved.env,
    ...(hint
      ? {
          note: rustAccelerationPromptNote(
            resolved.binaryPath,
            resolved.pathShadowed,
          ),
        }
      : {}),
  };
}

export interface PreparedEnvironment {
  options: SessionOptions;
  profile: RemoteProfileRef | undefined;
  rust: RustSessionActivation;
  canRetry: boolean;
}

/** User overrides win over login and Rust overlays. Account isolation is always applied last. */
export async function prepareEnvironment(
  input: SessionPreparation,
  refused: Refusals,
  given: SessionOptions,
): Promise<PreparedEnvironment> {
  const {
    machine: { login, services },
    params,
  } = input;
  const profile = parseRemoteProfileRef(params.profile);
  const profileEnv = await prepareProfile(input, profile, refused);
  const rust = await rustOptions(input, refused);
  const layer =
    refused.env === undefined &&
    typeof given.cwd === "string" &&
    given.cwd !== ""
      ? layerfsSessionEnv(given.cwd, { ...services.env, ...given.env })
      : undefined;
  const injected =
    refused.env === undefined &&
    (layer !== undefined ||
      Object.keys(login.overlay).length > 0 ||
      rust.env !== undefined);
  let options = given;
  if (injected) {
    options = {
      ...options,
      env: { ...layer, ...login.overlay, ...rust.env, ...given.env },
    };
  }
  if (rust.note !== undefined) {
    const current = given.appendSystemPrompt;
    options = {
      ...options,
      appendSystemPrompt:
        current === undefined || current === ""
          ? rust.note
          : `${current}\n\n${rust.note}`,
    };
  }
  if (profileEnv !== undefined) {
    options = {
      ...options,
      env: applyProfileEnvOverlay(options.env, profileEnv),
    };
  }
  return {
    options,
    profile,
    rust: rust.activation,
    canRetry: profileEnv === undefined && injected && given.env === undefined,
  };
}
