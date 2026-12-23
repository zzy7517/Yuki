import {
  stateTargets,
  type BoardTaskDetail,
  type InboxItemView,
  type ProvidersView,
  type RelayStatusView,
  type ScheduleView,
  type WorkspaceCleanupSettings,
} from "@yuki/client-contracts";
import { expect, test } from "nsh/test";
import { createHost } from "../src/services/host";

type IsExact<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Assert<T extends true> = T;

test("host.section and host.list infer exact payloads for static and dynamic targets while preserving explicit <T> overrides (缝隙15)", () => {
  const host = createHost();
  const relayStatus: RelayStatusView = {
    configured: true,
    url: "wss://relay.example.test",
    status: "connected",
    relayHostId: "rh_1",
    relayEpoch: 1,
    activeClients: 2,
    error: null,
  };
  const schedule: ScheduleView = {
    id: "sched_1",
    name: "Nightly",
    prompt: "Run checks",
    projectId: "proj_1",
    directoryId: "dir_1",
    machineId: "primary",
    cwd: "/work",
    agentId: "agent_1",
    runtimeId: "codex",
    model: null,
    thinkingLevel: null,
    cron: "0 2 * * *",
    timezone: "UTC",
    isolation: "worktree",
    archiveOnFinish: false,
    maxRuns: null,
    status: "active",
    nextRunAt: 1_765_000_000_000,
    lastRunAt: null,
    lastRunStatus: null,
    runCount: 1,
    pausedAt: null,
    lastError: null,
    remoteSyncedAt: null,
    createdAt: 1_764_000_000_000,
    updatedAt: 1_764_000_000_000,
  };

  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      relay: {
        version: 1,
        revisions: {},
        sections: { status: relayStatus, devices: [] },
      },
      schedules: {
        version: 1,
        revisions: {},
        sections: { list: [schedule] },
      },
      providers: {
        version: 1,
        revisions: {},
        sections: { config: { revision: "r1", providers: [] } },
      },
    },
  }));

  const inferredRelay = host.section("relay", "status");
  const inferredSchedules = host.section("schedules", "list");
  const inferredWorkspaces = host.section("workspaces", "settings");
  const inferredTask = host.section(stateTargets.task("t1"), "task");
  const listedSchedules = host.list("schedules");
  const listedInboxItems = host.list("inbox", "items");
  const legacyProviders = host.section<ProvidersView>("providers", "config");
  const customList = host.list<{ id: string }>("schedules", "list");

  const _relayCheck: Assert<
    IsExact<typeof inferredRelay, RelayStatusView | undefined>
  > = true;
  const _schedulesCheck: Assert<
    IsExact<typeof inferredSchedules, ScheduleView[] | undefined>
  > = true;
  const _workspacesCheck: Assert<
    IsExact<typeof inferredWorkspaces, WorkspaceCleanupSettings | undefined>
  > = true;
  const _taskCheck: Assert<
    IsExact<typeof inferredTask, BoardTaskDetail | undefined>
  > = true;
  const _listSchedulesCheck: Assert<
    IsExact<typeof listedSchedules, ScheduleView[]>
  > = true;
  const _listInboxCheck: Assert<
    IsExact<typeof listedInboxItems, InboxItemView[]>
  > = true;
  const _legacyProvidersCheck: Assert<
    IsExact<typeof legacyProviders, ProvidersView | undefined>
  > = true;
  const _customListCheck: Assert<IsExact<typeof customList, { id: string }[]>> =
    true;

  // @ts-expect-error `"places"` has no `"list"` section; caller must specify `"recent"` or `"clones"`.
  host.list("places");
  // @ts-expect-error `"relay.status"` is an object, not an array section.
  host.list("relay", "status");

  expect(inferredRelay).toEqual(relayStatus);
  expect(inferredSchedules).toEqual([schedule]);
  expect(inferredWorkspaces).toBeUndefined();
  expect(inferredTask).toBeUndefined();
  expect(listedSchedules).toEqual([schedule]);
  expect(listedInboxItems).toEqual([]);
  expect(legacyProviders?.revision).toBe("r1");
  expect(customList[0]?.id).toBe("sched_1");
  expect([
    _relayCheck,
    _schedulesCheck,
    _workspacesCheck,
    _taskCheck,
    _listSchedulesCheck,
    _listInboxCheck,
    _legacyProvidersCheck,
    _customListCheck,
  ]).not.toContain(false);
});
