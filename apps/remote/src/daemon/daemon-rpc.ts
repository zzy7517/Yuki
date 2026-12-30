import {
  ErrorCode,
  type MethodName,
  type DaemonStatus,
} from "@yuki/remote-protocol";
import type { DaemonRuntime } from "./daemon-lifecycle";
import { underWay, unread, type Shutdown } from "./daemon-state";
import { Refused } from "./errors";
import { rpcGroup, type Handling } from "./rpc";
import { serviceHandlers } from "./service-rpc";
import { sessionHandlers } from "./session-rpc";
import { sessionLauncher } from "./session-start";

interface DaemonDeps extends DaemonRuntime {
  shutdown: Shutdown;
}

/** Report all clients and all sessions, including unread output of a finished session. */
function daemonStatus({
  instance,
  state,
  bridges,
  machine,
}: DaemonDeps): DaemonStatus & Record<string, unknown> {
  const { self, own, startedAt, idleMs, unattendedMs } = instance;
  const { entries, clients, idleSince } = state;
  const { login, services, remoteBrowsers } = machine;
  return {
    ...self,
    own,
    uptimeMs: Date.now() - startedAt,
    idleMs,
    idleForMs: idleSince === null ? null : Date.now() - idleSince,
    unattendedMs,
    loginShell: {
      status: login.status,
      shell: login.shell,
      ms: login.ms,
      timedOut: login.timedOut,
      ...(login.problem === undefined ? {} : { problem: login.problem }),
      pathSegments: login.pathSegments.length,
      overlayNames: Object.keys(login.overlay),
    },
    sessions: Array.from(entries.values(), (entry) => ({
      sessionId: entry.sessionId,
      hostId: entry.hostId,
      runtimeId: entry.runtimeId,
      cwd: entry.cwd,
      live: !entry.dead,
      // A turn under way in it, as the runtime says (what a build is kept for, and what is never let go)…
      running: !entry.dead && underWay(entry),
      ...(!entry.dead && entry.work.hasTasks
        ? { nativeWork: true, restricted: entry.restricted }
        : {}),
      ...(!entry.dead && entry.pendingRequests.size > 0
        ? { pendingRequests: entry.pendingRequests.size }
        : {}),
      // …and whether it said what no host has read (kept for the host that comes back).
      unread: unread(entry),
      reason: entry.reason,
      startedAt: entry.startedAt,
      records: entry.ring.length,
      bytes: entry.ring.bytes,
      diskBytes: entry.ring.diskBytes,
      firstSeq: entry.ring.firstSeq,
      lastSeq: entry.ring.lastSeq,
      ageMs: Date.now() - entry.startedAt,
      operations: entry.ops.size,
    })),
    bridges: bridges.status(),
    clients: [...clients].map((client) => ({
      id: client.id,
      kind: client.kind,
      ageMs: Date.now() - client.connectedAt,
      attached: [...client.attached.entries()],
      sentRecords: client.sentRecords,
      acked: client.acked,
      framesIn: client.framesIn,
      bytesIn: client.bytesIn,
      framesOut: client.writer.frames,
      bytesOut: client.writer.bytes,
      deferred: client.deferred.length,
    })),
    places: services.placesRunning(),
    browsers: remoteBrowsers.status(),
    runtimes: services.registry.list().map((runtime) => runtime.id),
    memory: process.memoryUsage(),
  };
}

export type DaemonHandlers = Readonly<Record<MethodName, Handling>>;
type DaemonMethod = Extract<MethodName, "hello" | "ping" | `daemon.${string}`>;

/** The catalog checks completeness. hello advertises exactly the methods installed here. */
export function daemonHandlers(deps: DaemonDeps): DaemonHandlers {
  const {
    instance,
    state,
    monitor,
    machine,
    bridges,
    delivery: transport,
    sessions,
    shutdown,
  } = deps;
  const { log, self, own, idleMs, unattendedMs, retainBytes, startedAt } =
    instance;
  const { entries, liveSessions } = state;
  const { machineSampler } = monitor;
  const { services, login, remoteSchedules, remoteBrowsers } = machine;
  const { markDead } = sessions;
  const startSession = sessionLauncher(deps);
  const handling: DaemonHandlers = {
    ...rpcGroup<DaemonMethod>(transport, {
      hello: ({ reply }) => {
        reply({
          ...self,
          oar: "yuki-native",
          own: { ...own },
          capabilities: Object.keys(handling),
          runtimes: services.registry.list().map((runtime) => runtime.id),
          loginShell: {
            status: login.status,
            shell: login.shell,
            ms: login.ms,
            timedOut: login.timedOut,
            ...(login.problem === undefined ? {} : { problem: login.problem }),
            pathSegments: login.pathSegments.length,
          },
          idleMs,
          unattendedMs,
          retainBytes,
          home: services.env.HOME ?? process.env.HOME ?? "",
          resources: machineSampler.read(),
        });
      },
      ping: ({ reply }) => {
        reply({
          pong: Date.now(),
          pid: process.pid,
          uptimeMs: Date.now() - startedAt,
        });
      },
      "daemon.status": ({ reply }) => {
        reply(daemonStatus(deps));
      },
      "daemon.stop": ({ reply, params }) => {
        const live = liveSessions();
        // Check again at the point of stopping. Work can start after daemon.status.
        if (
          params.ifIdle === true &&
          (state.startingOrControlling > 0 ||
            live.some((entry) => underWay(entry)) ||
            remoteSchedules.hasInFlightRuns() ||
            remoteBrowsers.hasLiveTabs() ||
            remoteBrowsers.hasInFlightCommands() ||
            [...entries.values()].some((entry) => entry.dead && unread(entry)))
        ) {
          throw new Refused(
            ErrorCode.busy,
            "Work started or a session has unread output.",
          );
        }
        if (
          live.length > 0 &&
          params.force !== true &&
          params.ifIdle !== true
        ) {
          throw new Refused(
            ErrorCode.busy,
            `${live.length} session(s) still open`,
            { sessions: live.map((entry) => entry.sessionId) },
          );
        }
        reply({ stopping: true, sessions: live.length });
        shutdown("request", params.force === true && live.length > 0);
      },
    }),
    ...serviceHandlers(deps),
    ...sessionHandlers(transport, {
      entries,
      bridges,
      services,
      log,
      startSession,
      markDead,
    }),
  };
  return handling;
}
