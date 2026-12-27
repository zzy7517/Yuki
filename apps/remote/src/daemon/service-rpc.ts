import type { MethodName } from "@yuki/remote-protocol";
import type { DaemonRuntime } from "./daemon-lifecycle";
import { browserHandlers } from "./browser-rpc";
import { machineHandlers } from "./machine-rpc";
import { rustHandlers } from "./rust-rpc";
import { scheduleHandlers } from "./schedule-rpc";
import { workspaceHandlers } from "./workspace-rpc";
import { worktreeHandlers } from "./worktree-rpc";
import type { Handling } from "./rpc";

type ServiceMethod = Exclude<
  MethodName,
  "hello" | "ping" | `daemon.${string}` | `session.${string}`
>;

export function serviceHandlers({
  delivery: transport,
  machine,
  monitor,
}: DaemonRuntime): Record<ServiceMethod, Handling> {
  const { services, library, remoteSchedules, remoteBrowsers } = machine;
  return {
    ...machineHandlers(transport, services, library, monitor.resourceMonitor),
    ...workspaceHandlers(transport, services),
    ...worktreeHandlers(transport, services.worktrees),
    ...rustHandlers(transport, services),
    ...scheduleHandlers(transport, remoteSchedules),
    ...browserHandlers(transport, remoteBrowsers),
  };
}
