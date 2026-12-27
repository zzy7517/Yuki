import * as oar from "@botiverse/oar";
import * as kernel from "@botiverse/oar/kernel";
import { machineLibrary } from "@yuki/machine-library";
import {
  BROWSER_OPENED_NOTIFICATION,
  SCHEDULE_RUN_DISCARDED,
  SCHEDULE_RUN_UPDATED,
  type ScheduleRunDiscarded,
  type ScheduleRunUpdated,
} from "@yuki/remote-protocol";
import { loginShellEnvironment, type LoginShellCapture } from "../login-env";
import { createRemoteBrowsers, type RemoteBrowsers } from "./browsers";
import type { DaemonInstance } from "./daemon-instance";
import type { Client, DaemonState } from "./daemon-state";
import { createRemoteSchedules } from "./schedules";
import type { RemoteSchedules } from "./schedule-types";
import { makeServices, type Services } from "./services";
import type { Delivery } from "./session-delivery";

export interface DaemonServices {
  readonly services: Services;
  readonly login: LoginShellCapture;
  readonly library: ReturnType<typeof machineLibrary>;
  readonly remoteBrowsers: RemoteBrowsers;
  readonly remoteSchedules: RemoteSchedules;
}

/** Capture the machine environment once and deliver updates only to the relevant live connections. */
export async function daemonServices(
  instance: DaemonInstance,
  state: DaemonState,
  delivery: Delivery,
): Promise<DaemonServices> {
  const { at, options, unattendedMs, log } = instance;
  const { clients, hostClients } = state;
  const { notify } = delivery;
  // The login shell's environment, once, for everything the daemon starts.
  const login: LoginShellCapture =
    options.login ??
    (options.loginShell === false
      ? {
          status: "fallback",
          shell: "",
          ms: 0,
          timedOut: false,
          changed: [],
          pathSegments: [],
          problem: "not asked",
          overlay: {},
          env: {},
        }
      : await loginShellEnvironment({
          timeoutMs: options.loginTimeoutMs ?? 5000,
        }));
  log(
    "login-shell",
    login.status === "captured" ? "captured" : "fallback",
    login.problem === undefined
      ? {
          shell: login.shell,
          ms: login.ms,
          pathSegments: login.pathSegments.length,
          overlayNames: Object.keys(login.overlay),
        }
      : {
          shell: login.shell,
          ms: login.ms,
          timedOut: login.timedOut,
          problem: login.problem,
        },
  );
  const daemonBuild = options.build;
  const services = await makeServices({
    paths: at,
    login,
    withRuntimes: options.withRuntimes,
    build: daemonBuild,
    registry: options.registry,
    // What the dependencies of a worktree came to (`reposcan/deps.ts`): a line in the daemon's log
    // and nothing more, since a machine that cannot install them leaves the executor to it.
    warn: (message) => {
      log("deps", message);
    },
    oar,
    kernel,
  });

  const library = machineLibrary(
    at.root,
    (message) => {
      log("library", message);
    },
    (services.env.HOME ?? "") || undefined,
    services.env,
  );
  function notifySchedule(
    change:
      | Pick<ScheduleRunUpdated, "run">
      | Pick<ScheduleRunDiscarded, "runId">,
    scope: string | undefined,
  ): void {
    if (scope === undefined) {
      return;
    }
    const method =
      "run" in change ? SCHEDULE_RUN_UPDATED : SCHEDULE_RUN_DISCARDED;
    for (const client of hostClients()) {
      if (client.scheduleScope === scope) {
        notify(client, method, { ...change, scope });
      }
    }
  }
  const remoteSchedules = createRemoteSchedules({
    root: at.root,
    registry: services.registry,
    profiles: services.profiles,
    login,
    log: (event, data) => {
      log("schedules", event, data);
    },
    onRunStarted: (run, scope) => {
      notifySchedule({ run }, scope);
    },
    onRunUpdated: (run, scope) => {
      notifySchedule({ run }, scope);
    },
    onRunDiscarded: (runId, scope) => {
      notifySchedule({ runId }, scope);
    },
  });
  await remoteSchedules.init();
  const clientById = (clientId: number): Client | undefined => {
    for (const client of clients) {
      if (client.id === clientId && !client.closed) {
        return client;
      }
    }
    return undefined;
  };
  const remoteBrowsers = createRemoteBrowsers({
    root: at.root,
    env: services.env,
    ...(options.browserIdleMs === undefined
      ? {}
      : { browserIdleTimeoutMs: options.browserIdleMs }),
    unattendedMs: options.browserUnattendedMs ?? unattendedMs,
    log: (scope, message, extra) => {
      log(scope, message, extra);
    },
    isClientWritable: (clientId) => {
      const client = clientById(clientId);
      return client !== undefined && client.writer.writable;
    },
    onFrame: (clientId, frame) => {
      const client = clientById(clientId);
      if (client === undefined) {
        return;
      }
      notify(client, "browser.frame", frame);
    },
    onState: (state) => {
      for (const client of hostClients()) {
        notify(client, "browser.state", state);
      }
    },
    onSelectPopup: (popup) => {
      for (const client of hostClients()) {
        notify(client, "browser.selectPopup", popup);
      }
    },
    onDownload: (download) => {
      for (const client of hostClients()) {
        notify(client, "browser.download", download);
      }
    },
    onClosed: (closed) => {
      for (const client of hostClients()) {
        notify(client, "browser.closed", closed);
      }
    },
    onOpened: (opened) => {
      for (const client of hostClients()) {
        notify(client, BROWSER_OPENED_NOTIFICATION, opened);
      }
    },
  });
  return { services, login, library, remoteSchedules, remoteBrowsers };
}
