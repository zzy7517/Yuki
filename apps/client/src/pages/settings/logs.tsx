import type { SshHostResults, SshHostView } from "@yuki/client-contracts";
import type { Layout } from "../../components";
import { cleanup, computed, effect, signal, type Signal, View } from "nsh";
import {
  ActionMenu,
  Button,
  colors,
  grow,
  Header,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";
import { MenuRow } from "../../components/menu";
import { StatusDot } from "../../components/status-dot";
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
import {
  Callout,
  CodeBlock,
  SettingGroup,
  SettingRow,
  settingTriggerStyle,
} from "../../ui";
import { SettingsPageContainer, SettingsPageHeader } from "./layout";
import { emptyStyle } from "./section";

/** Popup width for choosing which SSH host's log to inspect. */
const hostPickerWidth = 288;
/** Trigger width for the host selector off phones. */
const hostTriggerWidth = 200;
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

  function hostStatus(item: SshHostView) {
    const status = sshStatus(item, keeps());
    return {
      word: status.word ?? uiText("sshStatusDisconnected"),
      tone: status.tone,
      running: status.verb === "connecting",
      failed: status.tone === "red",
    };
  }

  function hostSummary(item?: SshHostView) {
    if (!item) return undefined;
    return [sshAddress(item), hostStatus(item).word]
      .filter(Boolean)
      .join(" · ");
  }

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
                <SettingGroup>
                  <SettingRow
                    name={uiText("sshHostLabel")}
                    hint={hostSummary(active())}
                    wide
                  >
                    <If
                      when={hosts().length > 1 || !active()}
                      else={<Label lines={1}>{active()?.name}</Label>}
                    >
                      <ActionMenu
                        label={uiText("logsChooseHost")}
                        sheetTitle={uiText("logsChooseHost")}
                        value={
                          active()?.name ??
                          uiText(
                            selectedId()
                              ? "settingsMissingHost"
                              : "logsChooseHost",
                          )
                        }
                        truncateValue
                        leading={<Icon name="hardDrives" tone="mutedInk" />}
                        popupWidth={hostPickerWidth}
                        triggerStyle={settingTriggerStyle(hostTriggerWidth)}
                      >
                        <Each of={hosts()} key={(item) => item.id}>
                          {(item) => {
                            const chosen = () => item().id === activeId();
                            const status = () => hostStatus(item());
                            return (
                              <MenuRow
                                label={item().name}
                                description={hostSummary(item())}
                                role="menuitemradio"
                                checked={chosen()}
                                onSelect={() => selectedId.set(item().id)}
                                style={{
                                  ...row,
                                  paddingHorizontal: space[12],
                                  paddingVertical: space[8],
                                  gap: space[8],
                                }}
                              >
                                <StatusDot
                                  color={
                                    status().tone
                                      ? c()[status().tone!]
                                      : c().faint
                                  }
                                  running={status().running}
                                  failed={status().failed}
                                />
                                <Icon name="hardDrives" tone="muted" />
                                <View
                                  style={{
                                    flex: 1,
                                    minWidth: 0,
                                    gap: space[2],
                                  }}
                                >
                                  <Label lines={1}>{item().name}</Label>
                                  <Label variant="small" tone="muted" lines={1}>
                                    {hostSummary(item())}
                                  </Label>
                                </View>
                                <If when={chosen()}>
                                  <Icon name="check" size={icon.sm} />
                                </If>
                              </MenuRow>
                            );
                          }}
                        </Each>
                      </ActionMenu>
                    </If>
                  </SettingRow>
                </SettingGroup>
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
