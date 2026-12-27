import {
  installedSessionCapabilities,
  UnsupportedOptionError,
  type AvailableInstallation,
  type Runtime,
  type Session,
  type SessionOptions,
} from "@botiverse/oar";
import {
  isIsolatedProfileRuntime,
  type RustSessionActivation,
} from "@yuki/client-contracts";
import { isOneOf, isRecord } from "@yuki/json";
import { bridgeLocalMcpServers } from "@yuki/mcp-bridge";
import {
  ErrorCode,
  type RemoteProfileRef,
  type SessionOpening,
} from "@yuki/remote-protocol";
import { layerfsSessionEnv } from "@yuki/reposcan";
import {
  applyProfileEnvOverlay,
  isLeaderLaunch,
  ProfileRemovedError,
  ProfileStorageError,
  type ProfileEnvOverlay,
} from "@yuki/runtimes";
import {
  resolveRustSessionEnv,
  rustAccelerationPromptNote,
} from "../rust-acceleration";
import { isBundledBuild, selfPath } from "../self";
import type { DaemonInstance } from "./daemon-instance";
import type { DaemonServices } from "./daemon-services";
import { badRequest, Refused } from "./errors";
import { hostMcpServers } from "./mcp-bridges";
import { machineOptions, selectMcpServers } from "./permissions";
import { availableInstallation, parseRemoteProfileRef } from "./rpc";

type Refusals = NonNullable<Runtime["refusedSessionOptions"]>;
type OpeningMachine = Pick<DaemonServices, "services" | "library" | "login">;
type OpeningInstance = Pick<DaemonInstance, "at" | "options" | "log">;

export interface SessionPreparation {
  instance: OpeningInstance;
  machine: OpeningMachine;
  params: SessionOpening;
}

interface Capabilities {
  runtime: Runtime;
  installation: AvailableInstallation;
  refused: Refusals;
  supportsStdio: boolean;
}

function runtimeCapabilities({
  machine: { services },
  params,
}: SessionPreparation): Capabilities {
  const { runtimeId, placement } = params;
  const found = services.registry.get(runtimeId);
  if (found === undefined) {
    throw new Refused(
      ErrorCode.unknown_runtime,
      `no runtime ${runtimeId} on this machine`,
      { runtimes: services.registry.list().map((each) => each.id) },
    );
  }

  if (
    placement !== undefined &&
    !isOneOf(placement, ["auto", "shared", "isolated"])
  ) {
    throw badRequest("Unknown session placement");
  }
  const runtime =
    placement === undefined || placement === "auto"
      ? found
      : found.withPlacement(placement);
  const installation = availableInstallation(
    params.installation,
    "session.start",
  );
  const caps = installedSessionCapabilities(runtime, installation);
  const { mcpTransports } = caps;
  return {
    runtime,
    installation,
    refused: caps.refusedSessionOptions ?? {},
    supportsStdio:
      mcpTransports === undefined || mcpTransports.includes("stdio"),
  };
}

type LocalMcp = {
  options: SessionOptions;
  closeLocalMcp?: () => Promise<void>;
};

async function prepareMcp(
  {
    machine: { login, library },
    instance: { at, options, log },
    params,
  }: SessionPreparation,
  { refused, supportsStdio }: Capabilities,
): Promise<LocalMcp> {
  const {
    runtimeId,
    options: given = { cwd: process.cwd() },
    mcp = [],
  } = params;
  if (
    !isRecord(given) ||
    !Array.isArray(mcp) ||
    !mcp.every(
      (bridge) =>
        isRecord(bridge) &&
        typeof bridge.name === "string" &&
        typeof bridge.bridgeId === "string",
    )
  ) {
    throw badRequest("Invalid session options or MCP bridges");
  }
  const bridged = hostMcpServers(
    mcp,
    at,
    options.mcpShim,
    refused.mcpServerCredentials === undefined
      ? login.overlay.YUKI_MCP_SHIM_MAX_LINE_BYTES
      : undefined,
  );
  const catalog =
    params.runtimeLibrary === true && !isLeaderLaunch(given)
      ? await library.servers(runtimeId)
      : [];
  const selected = selectMcpServers(given, catalog, {
    hostBuild: options.build === "host",
    canBridgeLocalStdio:
      refused.mcpServers === undefined &&
      refused.mcpServerCredentials !== undefined &&
      supportsStdio,
    loginOverlay: login.overlay,
  });
  bridged.push(...selected.direct);

  if (selected.local.length === 0) {
    return { options: machineOptions(selected.given, bridged) };
  }
  const localBridged = await bridgeLocalMcpServers(
    selected.local,
    (message) => {
      log("mcp", message);
    },
    isBundledBuild()
      ? {
          shimArgs: (endpoint) => [
            selfPath(),
            "mcp",
            "--local-socket",
            endpoint,
          ],
        }
      : {},
  );

  try {
    bridged.push(...localBridged.servers);
    return {
      options: machineOptions(selected.given, bridged),
      closeLocalMcp: localBridged.close,
    };
  } catch (error) {
    await localBridged.close().catch(() => undefined);
    throw error;
  }
}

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

interface PreparedEnvironment {
  options: SessionOptions;
  profile: RemoteProfileRef | undefined;
  rust: RustSessionActivation;
  canRetry: boolean;
}

/** User overrides win over login and Rust overlays. Account isolation is always applied last. */
async function prepareEnvironment(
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

interface Opened {
  session: Session;
  rust: RustSessionActivation;
}

async function launch(
  input: SessionPreparation,
  capabilities: Capabilities,
  env: PreparedEnvironment,
  fallback: SessionOptions,
): Promise<Opened> {
  const { runtime, installation } = capabilities;
  try {
    return {
      session: await runtime.session(installation, env.options),
      rust: env.rust,
    };
  } catch (error) {
    if (
      !env.canRetry ||
      !(error instanceof UnsupportedOptionError) ||
      error.option !== "env"
    ) {
      throw error;
    }
    const { hostId, runtimeId } = input.params;
    input.instance.log(
      "session",
      "runtime refused env overlay; retrying without injected env",
      {
        hostId,
        runtimeId,
        message: error.message,
      },
    );
    return {
      session: await runtime.session(installation, fallback),
      rust:
        env.rust.status === "active"
          ? { status: "runtime_unsupported", reason: error.message }
          : env.rust,
    };
  }
}

export interface SessionPlan {
  profile: RemoteProfileRef | undefined;
  closeLocalMcp: (() => Promise<void>) | undefined;
  open: () => Promise<Opened>;
}

export async function prepareSession(
  input: SessionPreparation,
): Promise<SessionPlan> {
  const capabilities = runtimeCapabilities(input);
  const { options, closeLocalMcp } = await prepareMcp(input, capabilities);
  try {
    const env = await prepareEnvironment(input, capabilities.refused, options);
    return {
      profile: env.profile,
      closeLocalMcp,
      open: async () => launch(input, capabilities, env, options),
    };
  } catch (error) {
    await closeLocalMcp?.().catch(() => undefined);
    throw error;
  }
}
