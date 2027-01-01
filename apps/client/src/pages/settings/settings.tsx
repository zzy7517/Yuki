import { type AppearanceProps, Appearance } from "./appearance";
import {
  sectionDescriptor,
  useSettingsOverview,
  type SettingsSection,
} from "./overview";
import { computed, effect, signal, View, type JSX } from "nsh";

import { onlyMode } from "../../components/palettes";
import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";
import { BreadcrumbList, BreadcrumbSeparator } from "../../ui/breadcrumb";
import { createDismissable } from "../../ui/behaviors";
import { noWindowChrome, WindowChrome } from "../../ui/desktop-frame";
import {
  SettingCell,
  SettingGroup,
  type Layout,
  Button,
  colors,
  grow,
  Header,
  Icon,
  Label,
  Modal,
  row,
  SmoothScroll,
  control,
  icon,
  space,
} from "../../ui";

import { localizedText, uiText, useText } from "../../i18n";
import { sameHostIdentity } from "../../services/host-storage-key";
import { useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { LeaderSettings } from "./leader-settings";
import { AgentEditor } from "./agents/editor";

import { ArchiveSettings } from "./archive";
import { BetaSettings } from "./beta";
import { LogsSettings } from "./logs";
import { Machines } from "./machines/machines";
import { MachineLibrary } from "./library/machine-library";
import { MemoryPage } from "./memory";
import { ChatSettings } from "./chats";
import { PromptShortcutsSettings } from "./prompts";
import { HostSwitchLocks } from "./host-switch";
import { HostChoices, SettingsHostTabs } from "./host-picker";
import {
  settingsGroup,
  SettingsNavigation,
  useSectionTitle,
} from "./navigation";
import { NotificationSettings } from "./notifications";
import { ShortcutSettings } from "./shortcuts";
import { PluginsSettings } from "./plugins";
import { RemoteAccessSettings } from "./remote-access";
import { RuntimeList, RuntimeRefresh } from "./runtimes/runtime-list";
import { ChannelsSettings } from "./channels/channels";
import { SettingsPageContainer, SettingsPageHeader } from "./layout";
import { emptyStyle } from "./section";
import { AgentSetting } from "./setting-row";

import { TaskSettings } from "./tasks";
import { UsageSettings } from "./usage";
import { WorkspaceSettings } from "./workspaces";
import { checkForUpdates, UpdateSettings } from "./updates/update";

type SettingsProps = AppearanceProps & {
  initial: SettingsSection;
  layout: Layout;
  onTask: (id: string) => void;
  onConversation?: (id: string) => void;
  /** Start from a template instead: the workspace opens the template gallery; no link without it. */
  onTemplates?: () => void;
  onClose: () => void;
};

// Recreate the whole session (including forms, SSH logs and runtime caches)
// when switching services. A refreshed relay credential keeps its identity.
export function Settings(props: SettingsProps): JSX.Element {
  const host = useHost();
  const service = computed(host.address, { equals: sameHostIdentity });
  return (
    <Each of={[service()]}>
      {() => {
        const locks = signal(0);
        return (
          <HostSwitchLocks.Provider value={locks}>
            <SettingsSession {...props} />
          </HostSwitchLocks.Provider>
        );
      }}
    </Each>
  );
}

const ownPhoneHeader = (name: SettingsSection): boolean =>
  sectionDescriptor(name).ownPhoneHeader === true;

function SettingsSession(props: SettingsProps): JSX.Element {
  const host = useHost();
  const c = colors();
  const chrome = WindowChrome();
  if (props.layout === "desktop") {
    createDismissable({ onDismiss: props.onClose });
  }
  const text = useText();
  const sectionTitle = useSectionTitle();
  const section = signal<SettingsSection | undefined>(
    props.layout === "phone" && props.initial === "Agents"
      ? undefined
      : props.initial,
  );
  const logHostId = signal<string>();
  const agent = signal<string | undefined>();
  const addRuntime = signal(false);
  const phone = (): boolean => props.layout === "phone";
  const { available, machines, runtimes, summary, scope, people } =
    useSettingsOverview(() => onlyMode(props.paletteId) ?? props.theme);
  effect(() => {
    const current = section();
    if (!current) {
      return;
    }
    if (host.state().status !== "open" && host.state().ops.length === 0) {
      return;
    }
    const allowed = available();
    if (!allowed.some(({ name }) => name === current)) {
      section.set(allowed[0]?.name);
    }
  });
  // Pin the resolved target once a single-host page opens so adding another
  // machine later does not yank the user off the host they are editing.
  effect(() => {
    const name = section();
    if (
      name !== undefined &&
      (scope.edits(name) || name === "Tasks") &&
      (scope.editId() ?? "") === ""
    ) {
      const next = scope.target()?.id;
      if (next !== undefined && next !== "") {
        scope.editId.set(next);
      }
    }
  });
  const chooseTarget = (name: SettingsSection): boolean =>
    scope.edits(name) && !scope.target();
  const missingView = (name: SettingsSection): boolean =>
    scope.filters(name) && scope.missingView();
  const suspended = computed(() => {
    const name = section();
    return name && (chooseTarget(name) || missingView(name)) ? name : undefined;
  });
  const hostTabs = (name: SettingsSection): JSX.Element => (
    <If
      when={
        scope.choices().length > 1 &&
        (scope.filters(name) || (scope.edits(name) && scope.target()))
      }
    >
      <SettingsHostTabs
        scope={scope}
        edit={scope.edits(name)}
        style={
          name === "Usage"
            ? { marginHorizontal: 0, marginBottom: 0 }
            : undefined
        }
        phone={phone()}
      />
    </If>
  );
  const agentsLoad = useLoadState({ targets: () => ["agents"] });
  const roster = (name: SettingsSection): boolean =>
    name === "Custom agents" ||
    (name === "Agents" && !host.can("agents.resolveRuntime"));
  const sectionCount = (name: SettingsSection): number | undefined => {
    if (name === "Runtimes") {
      const machine = scope.target();
      return machine ? runtimes.installed(machine)?.length : undefined;
    }
    return ((roster(name) ? people().length : undefined) ?? 0) || undefined;
  };
  const sectionHint = (name: SettingsSection): string | undefined => {
    if (name === "Agents" && !host.can("agents.resolveRuntime")) {
      return undefined;
    }
    if (name === "Agents" && host.can("conversations.setLeaderProfile")) {
      return localizedText(
        "Set the Leader’s name, picture, runtime and instructions.",
        "设置 Leader 的名字、头像、运行方式和指令。",
      );
    }
    const { hint } = sectionDescriptor(name);
    return hint ? uiText(hint) : undefined;
  };
  /** The phone and the tablet page draw the header buttons 28px tall. */
  const tall = (): boolean => phone() || props.layout === "tablet";
  const actionSize = (): 28 | undefined => (tall() ? 28 : undefined);
  const actionStyle = (): { paddingHorizontal: 12; gap: 4 } | undefined =>
    tall() ? { paddingHorizontal: space[12], gap: space[4] } : undefined;
  const actions = (name: SettingsSection): JSX.Element => (
    <>
      <If
        when={roster(name) && (name === "Agents" || host.can("agents.create"))}
      >
        <Button
          label={uiText("new")}
          size={actionSize()}
          style={actionStyle()}
          icon="plus"
          onPress={() => {
            agent.set("new");
          }}
        />
      </If>
      <If when={name === "Runtimes" ? scope.target() : undefined}>
        {(machine) => (
          <>
            <RuntimeRefresh
              listing={runtimes}
              machine={machine()}
              online={scope.online()}
              phone={phone()}
            />
            <If when={host.can("agents.configureRuntime") && scope.online()}>
              <Button
                label={uiText("runtimeAdd")}
                disabled={
                  host.can("agents.runtimes") &&
                  !Array.isArray(runtimes.runtimes(machine()))
                }
                size={actionSize()}
                style={actionStyle()}
                icon="plus"
                tone="plain"
                onPress={() => {
                  addRuntime.set(true);
                }}
              />
            </If>
          </>
        )}
      </If>
      {/* Where the checkout stands is the host's to say: asked for, never pushed. */}
      <If when={name === "Update"}>
        <Button
          label={
            host.upgradeCheck()
              ? uiText("updateCheckAgain")
              : uiText("checkForUpdates")
          }
          size={actionSize()}
          style={actionStyle()}
          icon="refresh"
          spinIcon
          busy={host.upgradeChecking()}
          onPress={() => void checkForUpdates(host)}
        />
      </If>
    </>
  );
  const pageHeader = (name: SettingsSection): JSX.Element => (
    <>
      <SettingsPageHeader
        title={sectionTitle(name)}
        count={sectionCount(name)}
        description={sectionHint(name)}
        phone={tall()}
        actions={actions(name)}
      />
      {hostTabs(name)}
    </>
  );
  const content = (): JSX.Element => (
    <WindowChrome.Provider value={() => noWindowChrome}>
      <View style={{ ...row, ...grow, alignItems: "stretch" }}>
        <If when={!phone() || !section()}>
          <SettingsNavigation
            current={section()}
            phone={phone()}
            available={available}
            summary={summary}
            onSelect={(next) => {
              section.set(next);
            }}
          />
        </If>
        <If when={suspended()}>
          {(name): JSX.Element => (
            <View style={grow}>
              <If when={phone()}>
                <Header
                  title={text("settings")}
                  layout="phone"
                  onBack={() => {
                    section.set(undefined);
                  }}
                  backIconSize={icon.md}
                />
              </If>
              <SmoothScroll style={grow} scrollbar={false}>
                <SettingsPageContainer phone={phone()}>
                  <SettingsPageHeader
                    title={sectionTitle(name())}
                    phone={tall()}
                    description={sectionHint(name())}
                  />
                  <If
                    when={chooseTarget(name())}
                    else={
                      <EmptyState
                        size="page"
                        width="narrow"
                        style={emptyStyle}
                        status="empty"
                        loading={null}
                        error={null}
                        empty={{
                          title: uiText("settingsMissingHost"),
                          actions: [
                            {
                              label: uiText("settingsViewAll"),
                              onPress: () => {
                                scope.viewId.set(undefined);
                              },
                            },
                          ],
                        }}
                      />
                    }
                  >
                    <HostChoices
                      scope={scope}
                      phone={phone()}
                      testID={
                        name() === "Beta"
                          ? "beta-host-chooser"
                          : "library-host-chooser"
                      }
                    />
                  </If>
                </SettingsPageContainer>
              </SmoothScroll>
            </View>
          )}
        </If>
        <If when={suspended() ? undefined : section()}>
          {(current): JSX.Element => (
            <View style={grow}>
              <If when={phone() && !ownPhoneHeader(current())}>
                <Header
                  title={text("settings")}
                  layout={props.layout}
                  onBack={() => {
                    section.set(undefined);
                  }}
                  backIconSize={icon.md}
                />
              </If>
              <If
                when={
                  current() === "Agents" && host.can("agents.resolveRuntime")
                }
              >
                <LeaderSettings
                  phone={phone()}
                  header={pageHeader(current())}
                />
              </If>
              <If when={roster(current())}>
                <SmoothScroll style={grow} scrollbar={false}>
                  <SettingsPageContainer phone={phone()}>
                    {pageHeader(current())}
                    <If
                      when={people().length}
                      else={
                        <EmptyState
                          size="page"
                          width="narrow"
                          style={emptyStyle}
                          status={agentsLoad.shown()}
                          loading={
                            <ListSkeleton label={uiText("loadingAgents")} />
                          }
                          error={{
                            title: uiText("agentsDidNotLoad"),
                            description: agentsLoad.why(),
                            retry: agentsLoad.retry,
                            retrying: agentsLoad.retrying(),
                          }}
                          empty={{
                            title: uiText("settingsNoAgents"),
                            description:
                              current() === "Custom agents"
                                ? undefined
                                : uiText("settingsNoAgentsHint"),
                            actions:
                              current() === "Custom agents"
                                ? []
                                : [
                                    {
                                      label: uiText("newAgent"),
                                      icon: "plus",
                                      onPress: () => {
                                        agent.set("new");
                                      },
                                    },
                                  ],
                          }}
                        />
                      }
                    >
                      <SettingGroup>
                        <Each of={people()} key={(item) => item.id}>
                          {(item) => (
                            <SettingCell>
                              <AgentSetting
                                grouped
                                agent={item()}
                                avatar={
                                  props.layout === "tablet" ? 28 : undefined
                                }
                                phone={phone()}
                                listing={runtimes}
                                onPress={() => {
                                  agent.set(item().id);
                                }}
                              />
                            </SettingCell>
                          )}
                        </Each>
                      </SettingGroup>
                    </If>
                  </SettingsPageContainer>
                </SmoothScroll>
              </If>
              <If when={current() === "Machines"}>
                <Machines
                  machines={machines()}
                  layout={props.layout}
                  onTask={props.onTask}
                  onBack={() => {
                    section.set(undefined);
                  }}
                />
              </If>
              <If when={current() === "Logs"}>
                <LogsSettings
                  hostId={logHostId}
                  layout={props.layout}
                  onMachines={() => {
                    section.set("Machines");
                  }}
                  onBack={() => {
                    section.set(undefined);
                  }}
                />
              </If>
              <If when={current() === "Messaging"}>
                <ChannelsSettings
                  onAgent={(id) => {
                    agent.set(id);
                  }}
                  onConversation={props.onConversation}
                  phone={phone()}
                  onBack={() => {
                    section.set(undefined);
                  }}
                />
              </If>
              <If when={current() === "Remote access"}>
                <RemoteAccessSettings
                  phone={phone()}
                  header={pageHeader(current())}
                />
              </If>
              <If when={current() === "MCP servers"}>
                <MachineLibrary
                  target="mcp"
                  scope={scope}
                  listing={runtimes}
                  layout={props.layout}
                  onBack={() => {
                    section.set(undefined);
                  }}
                />
              </If>
              <If when={current() === "Skills"}>
                <MachineLibrary
                  target="skills"
                  scope={scope}
                  listing={runtimes}
                  layout={props.layout}
                  onBack={() => {
                    section.set(undefined);
                  }}
                />
              </If>
              <If when={current() === "Plugins"}>
                <PluginsSettings
                  phone={phone()}
                  onOpenSection={(next) => {
                    section.set(next);
                  }}
                />
              </If>
              <If when={current() === "Runtimes" ? scope.target() : undefined}>
                {(machine) => (
                  <SmoothScroll style={grow} scrollbar={false}>
                    <RuntimeList
                      machine={machine()}
                      online={scope.online()}
                      listing={runtimes}
                      phone={phone()}
                      header={pageHeader(current())}
                      addOpen={addRuntime}
                    />
                  </SmoothScroll>
                )}
              </If>
              <If when={current() === "Tasks"}>
                <TaskSettings
                  scope={scope}
                  phone={phone()}
                  header={pageHeader(current())}
                />
              </If>
              <If when={current() === "Memory"}>
                <MemoryPage phone={phone()} header={pageHeader(current())} />
              </If>
              <If when={current() === "Chats"}>
                <ChatSettings phone={phone()} header={pageHeader(current())} />
              </If>
              <If when={current() === "Prompts"}>
                <PromptShortcutsSettings phone={phone()} />
              </If>
              <If when={current() === "Workspaces"}>
                <WorkspaceSettings
                  onViewAll={() => {
                    scope.viewId.set(undefined);
                  }}
                  machineId={scope.viewId()}
                  phone={phone()}
                  header={pageHeader(current())}
                />
              </If>
              <If when={current() === "Archived"}>
                <ArchiveSettings
                  phone={phone()}
                  header={pageHeader(current())}
                />
              </If>
              <If when={current() === "Usage"}>
                <UsageSettings
                  hostTabs={hostTabs("Usage")}
                  machineId={scope.viewId()}
                  phone={phone()}
                />
              </If>
              <If when={current() === "Keyboard shortcuts"}>
                <ShortcutSettings
                  phone={phone()}
                  header={pageHeader(current())}
                />
              </If>
              <If when={current() === "Notifications"}>
                <NotificationSettings
                  phone={phone()}
                  header={pageHeader(current())}
                />
              </If>
              <If when={current() === "Appearance"}>
                <Appearance
                  phone={phone()}
                  header={pageHeader(current())}
                  theme={props.theme}
                  onTheme={props.onTheme}
                  paletteId={props.paletteId}
                  onPalette={props.onPalette}
                  chatWidth={props.chatWidth}
                  onChatWidth={props.onChatWidth}
                  chatRail={props.chatRail}
                  onChatRail={props.onChatRail}
                  onFonts={props.onFonts}
                />
              </If>
              <If when={current() === "Beta"}>
                <BetaSettings
                  scope={scope}
                  phone={phone()}
                  header={pageHeader(current())}
                  onConversation={props.onConversation}
                />
              </If>
              <If when={current() === "Update"}>
                <UpdateSettings
                  layout={props.layout}
                  header={pageHeader(current())}
                />
              </If>
            </View>
          )}
        </If>
      </View>
      <If when={agent()}>
        {(value) => (
          <AgentEditor
            mode="named"
            id={value() === "new" ? undefined : value()}
            machineId={
              value() === "new" && scope.filters("Agents")
                ? scope.viewId()
                : undefined
            }
            phone={phone()}
            tablet={props.layout === "tablet"}
            onClose={() => {
              agent.set(undefined);
            }}
            onRuntimes={() => {
              agent.set(undefined);
              section.set("Runtimes");
            }}
            onTemplates={
              host.can("agents.resolveRuntime")
                ? undefined
                : props.onTemplates &&
                  ((): void => {
                    agent.set(undefined);
                    props.onTemplates?.();
                  })
            }
          />
        )}
      </If>
    </WindowChrome.Provider>
  );
  return (
    <If
      when={phone()}
      else={
        <View
          testID="settings-page"
          style={{ ...grow, backgroundColor: c().canvas }}
        >
          <Header
            title={text("settings")}
            layout={props.layout}
            background="canvas"
            titleSlot={
              <BreadcrumbList
                style={{ flexWrap: "nowrap", gap: space[8], minWidth: 0 }}
              >
                <Label variant="small" tone="muted">
                  {text("settings")}
                </Label>
                <If when={section()}>
                  {(current) => (
                    <>
                      <BreadcrumbSeparator>
                        <Icon name="right" size={icon.sm} tone="faint" />
                      </BreadcrumbSeparator>
                      <Label variant="small" tone="muted">
                        {settingsGroup(current())}
                      </Label>
                      <BreadcrumbSeparator>
                        <Icon name="right" size={icon.sm} tone="faint" />
                      </BreadcrumbSeparator>
                      <Label
                        variant="small"
                        lines={1}
                        style={{ flexShrink: 1 }}
                      >
                        {sectionTitle(current())}
                      </Label>
                    </>
                  )}
                </If>
              </BreadcrumbList>
            }
            inset={
              props.layout === "desktop"
                ? Math.max(space[16], chrome().trafficLights + space[8])
                : space[16]
            }
            leading={
              <Button
                label={text("back")}
                icon="arrowLeft"
                iconOnly={props.layout === "tablet"}
                tone="ghost"
                iconSize={icon.md}
                size={control.sm}
                style={
                  props.layout === "tablet"
                    ? { paddingHorizontal: 0 }
                    : undefined
                }
                onPress={props.onClose}
              />
            }
          />
          {content()}
        </View>
      }
    >
      <Modal
        title={text("settings")}
        phone
        phonePage
        hideHeader
        height="100%"
        onClose={props.onClose}
      >
        <If when={!section()}>
          <Header
            title={text("settings")}
            layout="phone"
            onBack={props.onClose}
            backIconSize={icon.md}
          />
        </If>
        {content()}
      </Modal>
    </If>
  );
}
