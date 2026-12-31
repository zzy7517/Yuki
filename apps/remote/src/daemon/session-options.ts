import { isRecord } from "@yuki/json";
import { bridgeLocalMcpServers, relayLocalTools } from "@yuki/mcp-bridge";
import {
  ExternalRuntimeSessionError,
  isLeaderLaunch,
  leaderOptions,
  UnsupportedOptionError,
  type SessionOptions,
} from "@yuki/runtimes";
import { isBundledBuild, selfPath } from "../self";
import { openDaemonCli } from "./cli-session";
import type { DaemonSession } from "./daemon-state";
import { badRequest } from "./errors";
import { hostMcpServers } from "./mcp-bridges";
import { machineOptions, selectMcpServers } from "./permissions";
import {
  runtimeCapabilities,
  type SessionPreparation,
  type Capabilities,
} from "./session-capabilities";
import {
  prepareEnvironment,
  type PreparedEnvironment,
} from "./session-environment";

interface LocalMcp {
  options: SessionOptions;
  closeLocalMcp?: () => Promise<void>;
}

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
    options: requested = { cwd: process.cwd() },
    mcp = [],
  } = params;
  if (
    !isRecord(requested) ||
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
  let given = requested;
  if (params.blood?.restricted === true) {
    // Check installed capabilities before selecting MCP servers or preparing the profile.
    const policy = leaderOptions(runtimeId, refused, false);
    given = {
      ...requested,
      ...policy,
      ...(policy.env === undefined
        ? {}
        : { env: { ...requested.env, ...policy.env } }),
    };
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
          shimArgs: (endpoint): string[] => [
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
      closeLocalMcp: async () => {
        await localBridged.close();
      },
    };
  } catch (error) {
    await localBridged.close().catch(() => {});
    throw error;
  }
}

export interface Opened {
  session: DaemonSession;
  rust: PreparedEnvironment["rust"];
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
      error instanceof ExternalRuntimeSessionError &&
      installation.via === "executable" &&
      (runtime.id === "claude" ||
        (runtime.id === "codex" && isLeaderLaunch(env.options)))
    ) {
      return {
        session: await openDaemonCli(
          runtime.id,
          installation.command,
          env.options,
        ),
        rust: env.rust,
      };
    }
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
  rebindTaskMcp?: (endpoint: string) => void;
  capabilities: Capabilities;
  profile: PreparedEnvironment["profile"];
  closeLocalMcp: (() => Promise<void>) | undefined;
  open: () => Promise<Opened>;
}

export async function prepareSession(
  input: SessionPreparation,
  taskSocket?: string,
): Promise<SessionPlan> {
  const capabilities = runtimeCapabilities(input);
  if (
    taskSocket !== undefined &&
    (input.instance.options.build !== "host" ||
      input.params.mcp !== undefined ||
      !capabilities.supportsStdio ||
      capabilities.refused.mcpServers !== undefined)
  ) {
    throw badRequest("This session cannot use local task tools over stdio");
  }
  const relay =
    taskSocket === undefined ? undefined : await relayLocalTools(taskSocket);
  let local: LocalMcp | undefined = undefined;
  const close = async (): Promise<void> => {
    await Promise.allSettled([relay?.close(), local?.closeLocalMcp?.()]);
  };
  try {
    local = await prepareMcp(
      relay === undefined
        ? input
        : {
            ...input,
            params: {
              ...input.params,
              mcp: [{ name: "yuki", bridgeId: input.params.hostId }],
            },
            instance: {
              ...input.instance,
              options: {
                ...input.instance.options,
                mcpShim: {
                  command: process.execPath,
                  args: (): string[] => relay.args,
                },
              },
            },
          },
      capabilities,
    );
    const { options } = local;
    const env = await prepareEnvironment(input, capabilities.refused, options);
    return {
      capabilities,
      profile: env.profile,
      closeLocalMcp: relay === undefined ? local.closeLocalMcp : close,
      ...(relay === undefined ? {} : { rebindTaskMcp: relay.rebind }),
      open: launch.bind(null, input, capabilities, env, options),
    };
  } catch (error) {
    await close();
    throw error;
  }
}
