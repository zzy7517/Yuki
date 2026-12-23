import type { AgentRuntimeInfo, MachineView } from "@yuki/client-contracts";
import { cleanup, computed, signal, View } from "nsh";
import {
  Button,
  grow,
  Header,
  Icon,
  Label,
  type Layout,
  SmoothScroll,
} from "../../../components";
import { ListSkeleton } from "../../../components/loading-skeleton";
import { icon, space, weight } from "../../../components/tokens";
import { uiText, useText } from "../../../i18n";
import { Host, useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import { ListRow } from "../../../ui/list-row";
import { StatusLine } from "../section";
import { SettingsHostPicker, useSettingsHostStatus } from "../host-picker";
import { McpSettings } from "../mcp/server-list";
import { SkillSettings } from "../skills/skill-list";
import type { useSettingsOverview } from "../overview";
import { reachable, type RuntimeListing } from "../runtimes/listing";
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
  const selected = () => {
    const chosen = props.scope.selected();
    const choices = props.scope.choices();
    return chosen ? [chosen] : choices.length === 1 ? choices : [];
  };
  const text = useText();
  const title = () => text(props.target === "skills" ? "skills" : "mcpServers");
  return (
    <If when={host.can("agents.library")} else={<Pages {...props} />}>
      <If
        when={selected().length}
        else={
          <View style={grow}>
            <Header
              title={title()}
              onBack={props.layout === "phone" ? props.onBack : undefined}
            />
            <HostChoices scope={props.scope} />
          </View>
        }
      >
        <Each of={selected()} key={(machine) => machine.id}>
          {(machine) => (
            <If
              when={reachable(machine())}
              else={
                <Header title={uiText("reviewOffline")} onBack={props.onBack} />
              }
            >
              <Connected {...props} machine={machine()} />
            </If>
          )}
        </Each>
      </If>
    </If>
  );
}

const hostListWidth = 480;

function HostChoices(props: Pick<Props, "scope">) {
  const hostStatus = useSettingsHostStatus();
  return (
    <SmoothScroll style={grow} contentStyle={{ padding: space[16] }}>
      <View style={{ maxWidth: hostListWidth }}>
        <Label
          tone="mutedInk"
          variant="small"
          weight={weight.medium}
          style={{ paddingHorizontal: space[8], paddingBottom: space[4] }}
        >
          {uiText("settingsChooseHost")}
        </Label>
        <Each of={props.scope.choices()} key={(machine) => machine.id}>
          {(machine) => (
            <ListRow
              title={machine().name}
              leading={
                <Icon
                  name={machine().kind === "primary" ? "monitor" : "hardDrives"}
                  size={icon.md}
                  tone="mutedInk"
                />
              }
              trailing={<StatusLine status={hostStatus(machine())} />}
              chevron
              style={{ minHeight: space[48], paddingHorizontal: space[8] }}
              onPress={() => props.scope.select(machine().id)}
            />
          )}
        </Each>
      </View>
    </SmoothScroll>
  );
}

function Pages(props: Props & { machine?: MachineView }) {
  const host = useHost();
  const picker = () =>
    props.layout === "phone" &&
    props.machine &&
    props.scope.choices().length > 1 ? (
      <SettingsHostPicker scope={props.scope} phone inline />
    ) : undefined;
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
function Connected(props: Props & { machine: MachineView }) {
  const host = useHost();
  if (props.machine.kind === "primary") return <Pages {...props} />;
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
  let serial = 0;
  let active = true;
  cleanup(() => {
    active = false;
  });
  async function request(action?: string, input?: unknown) {
    const reply = await host.call(
      "agents",
      "library",
      { machineId, target, ...(action ? { action, input } : {}) },
      { timeoutMs: 125000 },
    );
    if (active && action !== "market" && reply.sequence > serial) {
      serial = reply.sequence;
      snapshot.set(reply.sections);
    }
    return reply.result;
  }
  const call = ((
    name: string,
    action: string,
    input?: unknown,
    options?: { timeoutMs?: number },
  ) =>
    name === target
      ? request(action, input)
      : host.call(name, action, input, options)) as typeof host.call;
  const scoped = { ...host, list, section, call };
  function load() {
    error.set(undefined);
    void request().catch((reason) => {
      if (active) error.set(problemText(reason, host.names));
    });
  }
  load();
  return (
    <If
      when={snapshot()}
      else={
        <View style={grow}>
          <Header title={props.machine.name} onBack={props.onBack} />
          <If when={error()} else={<ListSkeleton label={props.machine.name} />}>
            <Label>{error()}</Label>
            <Button label={uiText("retry")} onPress={load} />
          </If>
        </View>
      }
    >
      <Host.Provider value={scoped}>
        <Pages {...props} />
      </Host.Provider>
    </If>
  );
}
