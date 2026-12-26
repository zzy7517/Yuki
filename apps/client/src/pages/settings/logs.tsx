import type { SshHostResults, SshHostView } from "@yuki/client-contracts";
import type { Layout } from "../../components";
import { cleanup, computed, effect, signal, type Signal, View } from "nsh";
import {
  Button,
  colors,
  grow,
  Header,
  Label,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";
import { control, icon, space } from "../../components/tokens";
import { uiText, useText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";
import {
  sshAddress,
  sshStatus,
  useSshConnections,
  useSshHosts,
} from "../../services/ssh-hosts";
import { Callout, CodeBlock } from "../../ui";
import { HostTabs } from "./host-picker";
import { SettingsPageContainer, SettingsPageHeader } from "./layout";
import { emptyStyle } from "./section";

/** Recent lines visible before expanding a long log. */
const logPreviewLines = 20;

interface LogState {
  hostId: string;
  /** Undefined until the first successful read for this host. */
  log: string | undefined;
  loading: boolean;
  refreshing: boolean;
  error: unknown;
}

/**
 * Settings › Logs: the sole Settings surface for host logs (`sshHosts.details`).
 * Lists configured SSH hosts offline without initiating a connection, keeps the last
 * successfully read log visible during manual refreshes or refresh failures, and
 * discards stale responses if the selected host changes in flight.
 */
export function LogsSettings(props: {
  layout: Layout;
  hostId?: Signal<string | undefined>;
  onMachines: () => void;
  onBack: () => void;
}) {
  const host = useHost();
  const c = colors();
  const text = useText();
  const hosts = useSshHosts();
  const keeps = useSshConnections();
  const phone = () => props.layout === "phone";
  const tall = () => props.layout !== "desktop";
  const supported = () => host.can("sshHosts.details");
  const selectedId = props.hostId ?? signal<string>();
  const state = signal<LogState | undefined>(undefined);

  const active = computed<SshHostView | undefined>(() => {
    const list = hosts();
    const picked = selectedId();
    return picked
      ? list.find((one) => one.id === picked)
      : list.length === 1
        ? list[0]
        : undefined;
  });
  const activeId = computed(() => active()?.id);
  // Keep the sole connection when another one is added later in the session.
  effect(() => {
    if (!selectedId() && activeId()) selectedId.set(activeId());
  });

  let seq = 0;
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  async function load(hostId: string, manual: boolean) {
    if (!host.can("sshHosts.details")) {
      state.set({
        hostId,
        log: undefined,
        loading: false,
        refreshing: false,
        error: uiText("loadFailedUnsupported"),
      });
      return;
    }
    const token = ++seq;
    state.update((prev) => {
      const same = prev?.hostId === hostId;
      const kept = same ? prev.log : undefined;
      return {
        hostId,
        log: kept,
        loading: !manual && kept === undefined,
        refreshing: manual,
        error: same && kept === undefined ? prev.error : undefined,
      };
    });
    try {
      const result = await host.call<SshHostResults["details"]>(
        "sshHosts",
        "details",
        { hostId },
      );
      if (!alive || token !== seq || activeId() !== hostId) return;
      state.set({
        hostId,
        log: result.log ?? "",
        loading: false,
        refreshing: false,
        error: undefined,
      });
    } catch (problem) {
      if (!alive || token !== seq || activeId() !== hostId) return;
      state.update((prev) => ({
        hostId,
        log: prev?.hostId === hostId ? prev.log : undefined,
        loading: false,
        refreshing: false,
        error: problem,
      }));
    }
  }

  effect(() => {
    if (!supported()) {
      seq += 1;
      state.set(undefined);
      return;
    }
    const id = activeId();
    if (!id) {
      seq += 1;
      state.set(undefined);
      return;
    }
    void load(id, false);
  });

  function refresh() {
    const id = activeId();
    const now = state();
    if (!id || now?.loading || now?.refreshing) return;
    void load(id, true);
  }

  const tabs = computed(() =>
    hosts().map((item) => {
      const status = sshStatus(item, keeps());
      const address = sshAddress(item);
      const word = status.word ?? uiText("sshStatusDisconnected");
      return {
        id: item.id,
        name: item.name,
        address,
        detail: [address, word].join(" · "),
        note: status.tone === "green" ? undefined : word,
        color: c()[status.tone ?? "strong"],
        running: status.verb === "connecting",
        failed: status.tone === "red",
      };
    }),
  );
  const currentTab = () => tabs().find((tab) => tab.id === activeId());

  const currentLog = () => {
    const now = state();
    return now && now.hostId === activeId() ? now : undefined;
  };
  const hasLog = () => (currentLog()?.log ?? "").trim() !== "";
  const refreshProblem = () => {
    const now = currentLog();
    return now?.error !== undefined && now.log !== undefined
      ? now.error
      : undefined;
  };
  const actionSize = () => (tall() ? control.md : undefined);
  const actionStyle = () =>
    tall() ? { paddingHorizontal: space[12], gap: space[4] } : undefined;

  return (
    <>
      <If when={phone()}>
        <Header
          title={text("settings")}
          layout="phone"
          onBack={props.onBack}
          backIconSize={icon.md}
        />
      </If>
      <SmoothScroll style={grow} scrollbar={false}>
        <SettingsPageContainer phone={phone()} wide>
          <SettingsPageHeader
            title={text("logs")}
            description={uiText("logsHint")}
            phone={tall()}
            actions={
              <If when={supported() && active()}>
                <Button
                  label={uiText("logsRefresh")}
                  icon="refresh"
                  spinIcon
                  size={actionSize()}
                  style={actionStyle()}
                  busy={Boolean(currentLog()?.refreshing)}
                  disabled={Boolean(currentLog()?.loading)}
                  onPress={refresh}
                />
              </If>
            }
          />
          <If
            when={supported()}
            else={
              <EmptyState
                size="page"
                width="narrow"
                style={emptyStyle}
                status={
                  host.state().status === "open" || host.state().ops.length > 0
                    ? "error"
                    : "loading"
                }
                loading={<ListSkeleton label={uiText("logsLoading")} />}
                error={{
                  title: uiText("logsDidNotLoad"),
                  description: uiText("loadFailedUnsupported"),
                }}
                empty={{ title: uiText("loadFailedUnsupported") }}
              />
            }
          >
            <If
              when={hosts().length}
              else={
                <EmptyState
                  size="page"
                  width="narrow"
                  style={emptyStyle}
                  status="empty"
                  loading={null}
                  error={null}
                  empty={{
                    title: uiText("sshNoHostsYet"),
                    description: uiText("logsNoHostsHint"),
                    actions: [
                      {
                        label: uiText("logsOpenMachines"),
                        onPress: props.onMachines,
                      },
                    ],
                  }}
                />
              }
            >
              <>
                <If when={hosts().length > 1 || !active()}>
                  <HostTabs
                    label={uiText("logsChooseHost")}
                    items={tabs()}
                    selected={activeId()}
                    onSelect={selectedId.set}
                    phone={phone()}
                  />
                </If>
                <View
                  style={{
                    paddingHorizontal: space[16],
                    paddingBottom: space[12],
                  }}
                >
                  <Label variant="small" tone="muted">
                    {currentTab()?.detail ??
                      uiText(
                        selectedId() ? "settingsMissingHost" : "logsChooseHost",
                      )}
                  </Label>
                </View>
                <If when={active()}>
                  {(selected) => (
                    <View
                      style={{
                        paddingHorizontal: space[16],
                        gap: space[12],
                      }}
                    >
                      <If when={refreshProblem()}>
                        {(problem) => (
                          <Callout
                            tone="danger"
                            inline
                            title={uiText("logsDidNotLoad")}
                            description={problemText(problem(), host.names)}
                          />
                        )}
                      </If>
                      <If
                        when={hasLog()}
                        else={
                          <EmptyState
                            size="page"
                            width="narrow"
                            style={emptyStyle}
                            status={
                              currentLog()?.loading
                                ? "loading"
                                : currentLog()?.error !== undefined
                                  ? "error"
                                  : "empty"
                            }
                            loading={
                              <ListSkeleton label={uiText("logsLoading")} />
                            }
                            error={{
                              title: uiText("logsDidNotLoad"),
                              description: problemText(
                                currentLog()?.error,
                                host.names,
                              ),
                              problem: currentLog()?.error,
                              retry: refresh,
                              retrying: Boolean(currentLog()?.refreshing),
                            }}
                            empty={{
                              title: uiText("logsNoLog"),
                              description: uiText("logsEmptyHint"),
                            }}
                          />
                        }
                      >
                        <Each of={[selected()]} key={(item) => item.id}>
                          {(item) => (
                            <CodeBlock
                              title={uiText("logsEntryTitle", {
                                name: item().name,
                              })}
                              code={currentLog()?.log ?? ""}
                              copyLabel={uiText("logsCopy")}
                              tailLines={logPreviewLines}
                              size="page"
                            />
                          )}
                        </Each>
                      </If>
                    </View>
                  )}
                </If>
              </>
            </If>
          </If>
        </SettingsPageContainer>
      </SmoothScroll>
    </>
  );
}
