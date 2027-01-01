import { Button, grow, Header, Label, type Layout, space } from "../../../ui";
import type {
  MachineView,
  AgentRuntimeInfo,
  OperationResults,
} from "@yuki/client-contracts";
import {
  cleanup,
  computed,
  effect,
  signal,
  untracked,
  View,
  type JSX,
} from "nsh";

import { ListSkeleton } from "../../../components/loading-skeleton";

import { uiText } from "../../../i18n";
import { Host, useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import { LibraryOnline } from "./controller";
import { holdHostWhile, HostSwitchLocks } from "../host-switch";
import { SettingsHostTabs } from "../host-picker";
import { McpSettings } from "../mcp/server-list";
import { SkillSettings } from "../skills/skill-list";
import type { useSettingsOverview } from "../overview";
import type { RuntimeListing } from "../runtimes/listing";

interface Props {
  scope: ReturnType<typeof useSettingsOverview>["scope"];
  listing: RuntimeListing;
  target: "mcp" | "skills";
  layout: Layout;
  onBack: () => void;
}
export function MachineLibrary(props: Props): JSX.Element {
  const host = useHost();
  const holds = HostSwitchLocks();
  // Keep a draft mounted through a temporary outage. The outer keyed owner
  // still retires the entire page when its machine or service disappears.
  return (
    <If when={host.can("agents.library")} else={<Pages {...props} />}>
      <If when={props.scope.target()}>
        {(selected) => (
          <Each of={[selected()]} key={(machine) => machine.id}>
            {(machine) => (
              <If
                when={props.scope.online() || Boolean(holds?.())}
                else={
                  <LibraryHeader {...props} title={uiText("reviewOffline")} />
                }
              >
                <Connected {...props} machine={machine()} />
              </If>
            )}
          </Each>
        )}
      </If>
    </If>
  );
}

function libraryTabs(props: Props): JSX.Element {
  if (props.scope.choices().length < 2) {
    return undefined;
  }
  return (
    <SettingsHostTabs
      scope={props.scope}
      edit
      style={{ marginBottom: space[8] }}
      phone={props.layout === "phone"}
    />
  );
}

function LibraryHeader(props: Props & { title: string }): JSX.Element {
  return (
    <>
      <Header
        title={props.title}
        layout={props.layout}
        onBack={props.layout === "phone" ? props.onBack : undefined}
      />
      {libraryTabs(props)}
    </>
  );
}

function Pages(props: Props & { machine?: MachineView }): JSX.Element {
  const host = useHost();
  const picker = (): JSX.Element => props.machine && libraryTabs(props);
  const runtimes = (): AgentRuntimeInfo[] | undefined =>
    props.machine && (props.listing.installed(props.machine) ?? undefined);
  const targets = computed(() => {
    const machine = props.machine;
    if (!machine) {
      return;
    }
    return (props.listing.runtimes(machine) ?? [])
      .filter(
        (one) => one.status === "available" || one.status === "unauthenticated",
      )
      .map((one) => ({
        id: `runtime:${one.id}`,
        legacy:
          machine.kind === "primary"
            ? host
                .people()
                .filter(
                  (person) =>
                    person.runtime === one.id &&
                    (person.machineId ?? machine.id) === machine.id,
                )
                .map((person) => person.id)
            : [],
        runtime: one.id,
        name: one.label,
        machineId: machine.id,
      }));
  });
  return (
    <If
      when={props.target === "skills"}
      else={
        <McpSettings
          targets={targets()}
          runtimes={runtimes()}
          picker={picker()}
          layout={props.layout}
          onBack={props.onBack}
        />
      }
    >
      <SkillSettings
        machineId={
          props.machine?.kind === "primary" ? undefined : props.machine?.id
        }
        targets={targets()}
        runtimes={runtimes()}
        picker={picker()}
        layout={props.layout}
        onBack={props.onBack}
      />
    </If>
  );
}

// File previews are themselves requested by observing the snapshot.
// Publishing their unchanged sections would trigger the same reads again.
const contentReads = new Set(["read", "readFile", "files", "probe"]);
const libraryReads = new Set([
  ...contentReads,
  "market",
  "check",
  "tools",
  "checkUpdate",
  "checkUpdates",
]);

function withoutPrimaryInstall<T extends { have: string | null }>(item: T): T {
  return { ...item, have: null };
}

function Connected(props: Props & { machine: MachineView }): JSX.Element {
  const host = useHost();
  const local = props.machine.kind === "primary";
  const online = props.scope.online;
  const writes = signal(0);
  holdHostWhile(() => writes() > 0);
  const machineId = props.machine.id;
  const target = props.target;
  const snapshot = signal<Record<string, unknown>>();
  const error = signal<string>();
  const section: typeof host.section = (name: string, key: string): unknown =>
    name === target ? snapshot()?.[key] : host.section(name, key);
  const list = <T,>(name: string, key = "list"): T[] =>
    section<T[]>(name, key) ?? [];
  let connection = 0;
  let serial = 0;
  let active = true;
  cleanup(() => {
    active = false;
    connection++;
  });
  async function request(action?: string, input?: unknown): Promise<unknown> {
    const started = connection;
    const reply = await host.call(
      "agents",
      "library",
      {
        machineId,
        target,
        ...(action !== undefined && action !== "" ? { action, input } : {}),
      },
      { timeoutMs: 125_000, blocksHeartbeat: true },
    );
    if (started !== connection) {
      throw new Error(uiText("reviewOffline"));
    }
    if (
      (action === undefined || action === "" || !contentReads.has(action)) &&
      reply.sequence > serial
    ) {
      serial = reply.sequence;
      snapshot.set(reply.sections);
    }
    return reply.result;
  }
  // Both transports pass this boundary, including detail actions such as
  // login, remove and single-skill updates. Background reads never pin a host.
  const call = (async (
    name: string,
    action: string,
    input?: unknown,
    options?: { timeoutMs?: number },
  ) => {
    if (!active || !untracked(online)) {
      throw new Error(uiText("reviewOffline"));
    }
    if (name !== target) {
      return host.call(name, action, input, options);
    }
    // The public catalog belongs to the host. Its "have" aliases describe
    // primary installs. SSH pages check names against their own snapshot.
    if (!local && action === "market") {
      const started = connection;
      const result = await host.call<
        OperationResults["mcp" | "skills"]["market"]
      >(name, action, input, options);
      if (started !== connection) {
        throw new Error(uiText("reviewOffline"));
      }
      return "servers" in result
        ? {
            ...result,
            servers: result.servers.map(withoutPrimaryInstall),
          }
        : {
            ...result,
            skills: result.skills.map(withoutPrimaryInstall),
          };
    }
    const write = !libraryReads.has(action);
    if (write) {
      writes.update((count) => count + 1);
    }
    try {
      return await (local
        ? host.call(name, action, input, options)
        : request(action, input));
    } finally {
      if (write) {
        writes.update((count) => count - 1);
      }
    }
  }) as typeof host.call;
  const scoped = local ? { ...host, call } : { ...host, list, section, call };
  function load(): void {
    error.set(undefined);
    void request().catch((reason) => {
      if (active) {
        error.set(problemText(reason, host.names));
      }
    });
  }
  // The remote daemon numbers replies from one after a restart. Refresh
  // the list on reconnect, while the editor keeps its own unsaved text.
  if (!local) {
    effect(() => {
      if (online()) untracked(load);
      else {
        connection++;
        serial = 0;
      }
    });
  }
  return (
    <If
      when={local || snapshot()}
      else={
        <View style={grow}>
          <LibraryHeader {...props} title={props.machine.name} />
          <If when={error()} else={<ListSkeleton label={props.machine.name} />}>
            <Label>{error()}</Label>
            <Button label={uiText("retry")} onPress={load} />
          </If>
        </View>
      }
    >
      <LibraryOnline.Provider value={online}>
        <Host.Provider value={scoped}>
          <Pages {...props} />
        </Host.Provider>
      </LibraryOnline.Provider>
    </If>
  );
}
