import type { AgentRuntimeInfo, MachineView } from "@yuki/client-contracts";
import { cleanup, computed, effect, signal, untracked, View } from "nsh";
import { Button, grow, Header, Label, type Layout } from "../../../components";
import { ListSkeleton } from "../../../components/loading-skeleton";
import { uiText } from "../../../i18n";
import { Host, useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import { LibraryOnline } from "./controller";
import { holdHostWhile, HostSwitchLocks } from "../host-switch";
import { SettingsHostPicker } from "../host-picker";
import { McpSettings } from "../mcp/server-list";
import { SkillSettings } from "../skills/skill-list";
import type { useSettingsOverview } from "../overview";
import type { RuntimeListing } from "../runtimes/listing";
import { isInstalledRuntime } from "../runtimes/status";

interface Props {
  scope: ReturnType<typeof useSettingsOverview>["scope"];
  listing: RuntimeListing;
  target: "mcp" | "skills";
  layout: Layout;
  onBack: () => void;
}
export function MachineLibrary(props: Props) {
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
                when={props.scope.online() || !!holds?.()}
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

function LibraryPicker(props: Props) {
  return (
    <If when={props.scope.choices().length > 1}>
      <SettingsHostPicker
        scope={props.scope}
        edit
        phone={props.layout === "phone"}
      />
    </If>
  );
}

function LibraryHeader(props: Props & { title: string }) {
  return (
    <Header
      title={props.title}
      layout={props.layout}
      onBack={props.layout === "phone" ? props.onBack : undefined}
    >
      <LibraryPicker {...props} />
    </Header>
  );
}

function Pages(props: Props & { machine?: MachineView }) {
  const host = useHost();
  const picker = () =>
    props.machine ? <LibraryPicker {...props} /> : undefined;
  const runtimes = (): readonly AgentRuntimeInfo[] | undefined => {
    const machine = props.machine;
    if (!machine) return undefined;
    const list = props.listing.runtimes(machine);
    return list ? list.filter(isInstalledRuntime) : undefined;
  };
  const targets = computed(() => {
    const machine = props.machine;
    if (!machine) return undefined;
    return (props.listing.runtimes(machine) ?? [])
      .filter(
        (one) => one.status === "available" || one.status === "unauthenticated",
      )
      .map((one) => ({
        id: "runtime:" + one.id,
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
const contentReads = new Set(["market", "read", "readFile", "files", "probe"]);
const libraryReads = new Set([
  ...contentReads,
  "check",
  "tools",
  "checkUpdate",
  "checkUpdates",
]);

function Connected(props: Props & { machine: MachineView }) {
  const host = useHost();
  const local = props.machine.kind === "primary";
  const online = props.scope.online;
  const writes = signal(0);
  holdHostWhile(() => writes() > 0);
  const machineId = props.machine.id;
  const target = props.target;
  const snapshot = signal<Record<string, unknown>>();
  const error = signal<string>();
  const section = <T,>(name: string, key: string) =>
    name === target
      ? (snapshot()?.[key] as T | undefined)
      : host.section<T>(name, key);
  const list = <T,>(name: string, key = "list") =>
    section<T[]>(name, key) ?? [];
  let connection = 0;
  let serial = 0;
  let active = true;
  cleanup(() => {
    active = false;
  });
  async function request(action?: string, input?: unknown) {
    const started = connection;
    const reply = await host.call(
      "agents",
      "library",
      { machineId, target, ...(action ? { action, input } : {}) },
      { timeoutMs: 125000 },
    );
    if (!active || started !== connection)
      throw new Error(uiText("reviewOffline"));
    if ((!action || !contentReads.has(action)) && reply.sequence > serial) {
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
    if (!active || !untracked(online)) throw new Error(uiText("reviewOffline"));
    if (name !== target) return host.call(name, action, input, options);
    const write = !libraryReads.has(action);
    if (write) writes.update((count) => count + 1);
    try {
      return await (local
        ? host.call(name, action, input, options)
        : request(action, input));
    } finally {
      if (write) writes.update((count) => count - 1);
    }
  }) as typeof host.call;
  const scoped = local ? { ...host, call } : { ...host, list, section, call };
  function load() {
    error.set(undefined);
    void request().catch((reason) => {
      if (active) error.set(problemText(reason, host.names));
    });
  }
  // The remote daemon numbers replies from one after a restart. Refresh
  // the list on reconnect, while the editor keeps its own unsaved text.
  if (!local)
    effect(() => {
      if (online()) untracked(load);
      else {
        connection++;
        serial = 0;
      }
    });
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
