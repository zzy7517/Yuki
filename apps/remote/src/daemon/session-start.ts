import type { Session } from "@botiverse/oar";
import {
  ErrorCode,
  type SessionAlreadyExistsData,
  type SessionOpening,
} from "@yuki/remote-protocol";
import { isLeaderLaunch, YUKI_MCP_BRIDGE_NAME } from "@yuki/runtimes";
import type { DaemonRuntime } from "./daemon-lifecycle";
import type { Client, DaemonState } from "./daemon-state";
import { Refused, remoteError } from "./errors";
import { text } from "./rpc";
import { prepareSession, type SessionPlan } from "./session-options";
import { publish, type Started } from "./session-publish";

function requireRunning(state: DaemonState): void {
  if (state.stopping) {
    throw new Refused(ErrorCode.busy, "Daemon is stopping.");
  }
}

async function open(
  deps: DaemonRuntime,
  client: Client,
  params: SessionOpening,
  plan: SessionPlan,
): Promise<Started> {
  const {
    bridges,
    instance: { log },
    state,
  } = deps;
  const {
    hostId,
    runtimeId,
    options: given = { cwd: process.cwd() },
    mcp = [],
  } = params;
  const bridgeIds = bridges.register(hostId, client, mcp);
  const began = Date.now();
  let session: Session | undefined = undefined;
  try {
    requireRunning(state);
    const launched = await plan.open();
    session = launched.session;
    requireRunning(state);
    // Antigravity can report a successful resume after abandoning MCP preload.
    // Only reject before publishing any records, when no prompt has been sent.
    if (
      runtimeId === "antigravity" &&
      isLeaderLaunch(given) &&
      bridges.lostPending(bridgeIds, YUKI_MCP_BRIDGE_NAME)
    ) {
      throw new Refused(
        ErrorCode.leader_mcp_preload,
        "Antigravity lost the Yuki MCP connection during startup. The message was not sent.",
      );
    }

    const previous = state.entries.get(session.id);
    if (previous && !previous.dead) {
      throw new Refused(
        ErrorCode.already_exists,
        "The runtime returned a session id that is still active.",
      );
    }
    return publish(deps, client, params, {
      ...launched,
      bridgeIds,
      began,
      plan,
    });
  } catch (error) {
    // The launcher owns everything until the ring and observer are both published.
    let shaped = error instanceof Refused ? error.shape : remoteError(error);
    try {
      await session?.dispose();
    } catch (releaseError) {
      // The host may retry leader_mcp_preload only after a confirmed release.
      shaped = remoteError(releaseError);
    }
    bridges.endSession(bridgeIds);
    log("session", "open failed", {
      hostId,
      runtimeId,
      ms: Date.now() - began,
      error: shaped.data,
      message: shaped.message,
    });
    throw new Refused(shaped.code, shaped.message, shaped.data);
  }
}

/** Reserve host IDs synchronously, before the first call out to a runtime or machine service. */
export function sessionLauncher(
  deps: DaemonRuntime,
): (client: Client, params: SessionOpening) => Promise<Started> {
  const {
    state: { entries },
  } = deps;
  const startingHostIds = new Set<string>();
  return async (client, params) => {
    const hostId = text(params, "hostId");
    text(params, "runtimeId");
    const existing = [...entries.values()].find(
      (entry) => entry.hostId === hostId && !entry.dead,
    );
    if (existing !== undefined) {
      throw new Refused(
        ErrorCode.already_exists,
        `a session for ${hostId} is already open`,
        {
          sessionId: existing.sessionId,
          restricted: existing.restricted,
          runtimeId: existing.runtimeId,
          cwd: existing.cwd,
          ...(existing.profileId === null
            ? {}
            : { profileId: existing.profileId }),
        } satisfies SessionAlreadyExistsData,
      );
    }
    if (startingHostIds.has(hostId)) {
      throw new Refused(
        ErrorCode.already_exists,
        `a session for ${hostId} is already starting`,
      );
    }
    startingHostIds.add(hostId);
    try {
      const plan = await prepareSession({
        params,
        instance: deps.instance,
        machine: deps.machine,
      });
      try {
        return await open(deps, client, params, plan);
      } catch (error) {
        await plan.closeLocalMcp?.().catch(() => {});
        throw error;
      }
    } finally {
      startingHostIds.delete(hostId);
    }
  };
}
