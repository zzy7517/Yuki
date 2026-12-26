import type { Layout } from "../../components";
import type { AppearanceProps } from "./appearance";
import { useSettingsOverview, type SettingsSection } from "./overview";
import { computed, effect, signal, View } from "nsh";
import {
  Button,
  colors,
  grow,
  Header,
  Icon,
  Label,
  Modal,
  row,
  SmoothScroll,
} from "../../components";
import { onlyMode } from "../../components/palettes";
import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";
import { createDismissable } from "../../ui/behaviors";
import { noWindowChrome, WindowChrome } from "../../ui/desktop-frame";
import { SettingCell, SettingGroup } from "../../ui";
import { control, icon, space } from "../../components/tokens";
import { uiText, useText } from "../../i18n";
import { sameHostIdentity } from "../../services/host-storage-key";
import { useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { LeaderSettings } from "./leader-settings";
import { AgentEditor } from "./agents/editor";
import { Appearance } from "./appearance";
import { ArchiveSettings } from "./archive";
import { BetaSettings } from "./beta";
import { LogsSettings } from "./logs";
import { Machines } from "./machines/machines";
import { MachineLibrary } from "./library/machine-library";
import { MemoryPage } from "./memory";
import { ChatSettings } from "./chats";
import { PromptShortcutsSettings } from "./prompts";
import { HostSwitchLocks } from "./host-switch";
import { HostChoices, SettingsHostPicker } from "./host-picker";
import {
  settingsGroup,
  SettingsNavigation,
  useSectionTitle,
} from "./navigation";
import { NotificationSettings } from "./notifications";
import { PluginsSettings } from "./plugins";
import { RemoteAccessSettings } from "./remote-access";
import { RuntimeList } from "./runtimes/runtime-list";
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
  onTask: (id: string, returnToPage?: boolean) => void;
  onConversation?: (id: string) => void;
  /** Start from a template instead: the workspace opens the template gallery; no link without it. */
  onTemplates?: () => void;
  onClose: () => void;
};

// Recreate the whole session (including forms, SSH logs and runtime caches)
// when switching services. A refreshed relay credential keeps its identity.
export function Settings(props: SettingsProps) {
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

function SettingsSession(props: SettingsProps) {
  const host = useHost();
  const c = colors();
  const chrome = WindowChrome();
  if (props.layout === "desktop")
    createDismissable({ onDismiss: props.onClose });
  const text = useText();
  const sectionTitle = useSectionTitle();
  const section = signal<SettingsSection | undefined>(
    props.layout === "phone" && props.initial === "Agents"
      ? undefined
      : props.initial,
  );
  const logHostId = signal<string>();
  const agent = signal<string | undefined>(undefined);
  const phone = () => props.layout === "phone";
  const { available, machines, runtimes, summary, scope, people } =
    useSettingsOverview(() => onlyMode(props.paletteId) ?? props.theme);
  effect(() => {
    const current = section();
    if (!current) return;
    if (host.state().status !== "open" && host.state().ops.length === 0) return;
    const allowed = available();
    if (!allowed.some(([name]) => name === current)) {
      section.set(allowed[0]?.[0]);
    }
  });
  // Pin even an implicit single-machine edit, but only once an editor opens.
  // Adding a machine then keeps the editor. Removing one never redirects it.
  effect(() => {
    const name = section();
    if (
      name &&
      scope.edits(name) &&
      !scope.editId() &&
      scope.choices().length === 1
    )
      scope.editId.set(scope.choices()[0]?.id);
  });
  const chooseTarget = (name: SettingsSection) =>
    scope.edits(name) && !scope.target();
  const missingView = (name: SettingsSection) =>
    scope.filters(name) && scope.missingView();
  const suspended = computed(() => {
    const name = section();
    return name && (chooseTarget(name) || missingView(name)) ? name : undefined;
  });
  const picker = (name: SettingsSection) => (
    <If
      when={
        scope.choices().length > 1 &&
        (scope.filters(name) || (scope.edits(name) && scope.target()))
      }
    >
      <SettingsHostPicker
        scope={scope}
        edit={scope.edits(name)}
        phone={phone()}
      />
    </If>
  );
  const agentsLoad = useLoadState({ targets: () => ["agents"] });
  const roster = (name: SettingsSection) =>
    name === "Custom agents" ||
    (name === "Agents" && !host.can("agents.resolveRuntime"));
  const sectionCount = (name: SettingsSection) => {
    return (roster(name) ? people().length : undefined) || undefined;
  };
  const sectionHint = (name: SettingsSection) => {
    switch (name) {
      case "Agents":
        return host.can("agents.resolveRuntime")
          ? uiText("leaderSettingsHint")
          : undefined;
      case "Custom agents":
        return uiText("customAgentsSettingsHint");
      case "Runtimes":
        return uiText("runtimesHint");
      case "Remote access":
        return uiText("relayDescription");
      case "Plugins":
        return uiText("hostPluginsHint");
      case "Appearance":
        return uiText("appearanceSettingsHint");
      case "Notifications":
        return uiText("notificationsSettingsHint");
      case "Chats":
        return uiText("chatsSettingsHint");
      case "Prompts":
        return uiText("promptsSettingsHint");
      case "Tasks":
        return uiText("tasksSettingsHint");
      case "Memory":
        return uiText("memorySettingsHint");
      case "Workspaces":
        return uiText("workspacesSettingsHint");
      case "Archived":
        return uiText("archivedSettingsHint");
      case "Update":
        return uiText("updateSettingsHint");
      case "Beta":
        return uiText("betaSettingsHint");
      default:
        return undefined;
    }
  };
  /** Panes that draw their own phone header instead of relying on the Settings shell's phone bar. */
  const ownPhoneHeader = (name: SettingsSection) =>
    name === "Machines" ||
    name === "Logs" ||
    name === "Messaging" ||
    name === "MCP servers" ||
    name === "Skills";
  /** The phone and the tablet page draw the header buttons 28px tall. */
  const tall = () => phone() || props.layout === "tablet";
  const actionSize = () => (tall() ? 28 : undefined);
  const actionStyle = () =>
    tall() ? { paddingHorizontal: space[12], gap: space[4] } : undefined;
  const actions = (name: SettingsSection) => (
    <>
      <If
        when={roster(name) && (name === "Agents" || host.can("agents.create"))}
      >
        <Button
          label={uiText("new")}
          size={actionSize()}
          style={actionStyle()}
          icon="plus"
          onPress={() => agent.set("new")}
        />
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
  const pageHeader = (name: SettingsSection) => (
    <SettingsPageHeader
      title={sectionTitle(name)}
      count={sectionCount(name)}
      description={sectionHint(name)}
      phone={tall()}
      actions={
        <>
          <If when={!phone()}>{picker(name)}</If>
          {actions(name)}
        </>
      }
    />
  );
  const content = () => (
    <WindowChrome.Provider value={() => noWindowChrome}>
      <View style={{ ...row, ...grow, alignItems: "stretch" }}>
        <If when={!phone() || !section()}>
          <SettingsNavigation
            current={section()}
            phone={phone()}
            available={available}
            summary={summary}
            onSelect={(next) => section.set(next)}
          />
        </If>
        <If when={suspended()}>
          {(name) => (
            <View style={grow}>
              <If when={phone()}>
                <Header
                  title={text("settings")}
                  layout="phone"
                  onBack={() => section.set(undefined)}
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
                              onPress: () => scope.viewId.set(undefined),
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
          {(current) => (
            <View style={grow}>
              <If when={phone() && !ownPhoneHeader(current())}>
                <Header
                  title={text("settings")}
                  layout={props.layout}
                  onBack={() => section.set(undefined)}
                  backIconSize={icon.md}
                >
                  {picker(current())}
                </Header>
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
                                      onPress: () => agent.set("new"),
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
                                onPress={() => agent.set(item().id)}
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
                  onBack={() => section.set(undefined)}
                />
              </If>
              <If when={current() === "Logs"}>
                <LogsSettings
                  hostId={logHostId}
                  layout={props.layout}
                  onMachines={() => section.set("Machines")}
                  onBack={() => section.set(undefined)}
                />
              </If>
              <If when={current() === "Messaging"}>
                <ChannelsSettings
                  onAgent={(id) => agent.set(id)}
                  onConversation={props.onConversation}
                  phone={phone()}
                  onBack={() => section.set(undefined)}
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
                  onBack={() => section.set(undefined)}
                />
              </If>
              <If when={current() === "Skills"}>
                <MachineLibrary
                  target="skills"
                  scope={scope}
                  listing={runtimes}
                  layout={props.layout}
                  onBack={() => section.set(undefined)}
                />
              </If>
              <If when={current() === "Plugins"}>
                <PluginsSettings
                  phone={phone()}
                  onOpenSection={(next) => section.set(next)}
                />
              </If>
              <If when={current() === "Runtimes"}>
                <SmoothScroll style={grow} scrollbar={false}>
                  <RuntimeList
                    machineId={scope.viewId()}
                    listing={runtimes}
                    phone={phone()}
                    header={pageHeader(current())}
                  />
                </SmoothScroll>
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
                  onViewAll={() => scope.viewId.set(undefined)}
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
                  picker={<If when={!phone()}>{picker("Usage")}</If>}
                  machineId={scope.viewId()}
                  phone={phone()}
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
                  onTask={props.onTask}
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
            onClose={() => agent.set(undefined)}
            onRuntimes={() => {
              agent.set(undefined);
              section.set("Runtimes");
            }}
            onTemplates={
              host.can("agents.resolveRuntime")
                ? undefined
                : props.onTemplates &&
                  (() => {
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
              <View style={{ ...row, gap: space[8], minWidth: 0 }}>
                <Label variant="small" tone="muted">
                  {text("settings")}
                </Label>
                <If when={section()}>
                  {(current) => (
                    <>
                      <Icon name="right" size={icon.sm} tone="faint" />
                      <Label variant="small" tone="muted">
                        {settingsGroup(current())}
                      </Label>
                      <Icon name="right" size={icon.sm} tone="faint" />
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
              </View>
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
