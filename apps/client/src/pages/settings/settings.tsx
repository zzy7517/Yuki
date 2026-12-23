import type { Layout } from "../../components";
import type { AppearanceProps } from "./appearance";
import {
  settingSectionsOf,
  useSettingsOverview,
  type SettingsSection,
} from "./overview";
import { effect, signal, View } from "nsh";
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
import { Badge } from "../../ui/badge";
import { createDismissable } from "../../ui/behaviors";
import { noWindowChrome, WindowChrome } from "../../ui/desktop-frame";
import { control, icon, space } from "../../components/tokens";
import { uiText, useText } from "../../i18n";
import { useHost } from "../../services/host";
import { useFeatures } from "../../services/features";
import { useLoadState } from "../../services/load-status";
import { LeaderSettings } from "./leader-settings";
import { AgentEditor } from "./agents/editor";
import { Appearance } from "./appearance";
import { ArchiveSettings } from "./archive";
import { LogsSettings } from "./logs";
import { Machines } from "./machines/machines";
import { MachineLibrary } from "./library/machine-library";
import { MemoryPage } from "./memory";
import { ChatSettings } from "./chats";
import { QuickMessagesSettings } from "./quick-messages";
import { SettingsHostPicker } from "./host-picker";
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
import { emptyStyle, SectionHeader } from "./section";
import { AgentSetting } from "./setting-row";

import { TaskSettings } from "./tasks";
import { UsageSettings } from "./usage";
import { WorkspaceSettings } from "./workspaces";
import { checkForUpdates, UpdateSettings } from "./updates/update";

export function Settings(
  props: AppearanceProps & {
    initial: SettingsSection;
    layout: Layout;
    onConnect: () => void;
    onTask: (id: string, returnToPage?: boolean) => void;
    onConversation?: (id: string) => void;
    /** Start from a template instead: the workspace opens the template gallery; no link without it. */
    onTemplates?: () => void;
    onClose: () => void;
  },
) {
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
  const agent = signal<string | undefined>(undefined);
  const phone = () => props.layout === "phone";
  const features = useFeatures();
  effect(() => {
    const current = section();
    if (!current) return;
    if (host.state().status !== "open" && host.state().ops.length === 0) return;
    const allowed = settingSectionsOf(
      features,
      host.can("agents.resolveRuntime") && host.can("agents.update"),
    );
    if (!allowed.some(([name]) => name === current)) {
      section.set(allowed[0]?.[0]);
    }
  });
  const { machines, runtimes, summary, scope, people } = useSettingsOverview(
    () => onlyMode(props.paletteId) ?? props.theme,
  );
  const agentsLoad = useLoadState({ targets: () => ["agents"] });
  const roster = (name: SettingsSection) =>
    name === "Custom agents" ||
    (name === "Agents" && !host.can("agents.resolveRuntime"));
  const sectionCount = (name: SettingsSection) =>
    (roster(name) ? people().length : undefined) || undefined;
  const sectionHint = (name: SettingsSection) => {
    if (name === "Runtimes") return uiText("runtimesHint");
    if (name === "Remote access") return uiText("relayDescription");
    if (name === "Plugins") return uiText("hostPluginsHint");
    return undefined;
  };
  /** Panes that draw their own header instead of the section header. */
  const ownHeader = (name: SettingsSection) =>
    name === "Machines" ||
    name === "Logs" ||
    name === "Messaging" ||
    name === "MCP servers" ||
    name === "Skills" ||
    name === "Quick messages";
  /** The phone and the tablet page draw the section header's row and buttons 28px tall. */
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
  const content = () => (
    <WindowChrome.Provider value={() => noWindowChrome}>
      <View style={{ ...row, ...grow, alignItems: "stretch" }}>
        <If when={!phone() || !section()}>
          <SettingsNavigation
            current={section()}
            phone={phone()}
            summary={summary}
            scope={scope}
            onSelect={(next) => section.set(next)}
          />
        </If>
        <If when={section()}>
          {(current) => (
            <View style={grow}>
              <If when={phone() && !ownHeader(current())}>
                <Header
                  title={text("settings")}
                  layout={props.layout}
                  onBack={() => section.set(undefined)}
                  backIconSize={icon.md}
                >
                  <If when={scope.includes(current())}>
                    <SettingsHostPicker scope={scope} phone inline />
                  </If>
                </Header>
              </If>
              <If when={!ownHeader(current()) && current() !== "Archived"}>
                <SectionHeader
                  title={sectionTitle(current())}
                  count={sectionCount(current())}
                  description={sectionHint(current())}
                  phone={tall()}
                >
                  {actions(current())}
                </SectionHeader>
              </If>
              <If
                when={
                  current() === "Agents" && host.can("agents.resolveRuntime")
                }
              >
                <LeaderSettings phone={phone()} />
              </If>
              <If when={roster(current())}>
                <If
                  when={people().length}
                  else={
                    <EmptyState
                      size="page"
                      width="narrow"
                      style={emptyStyle}
                      status={agentsLoad.shown()}
                      loading={<ListSkeleton label={uiText("loadingAgents")} />}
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
                  <SmoothScroll style={grow} scrollbar={false}>
                    <Each of={people()} key={(item) => item.id}>
                      {(item) => (
                        <AgentSetting
                          agent={item()}
                          avatar={props.layout === "tablet" ? 28 : undefined}
                          phone={phone()}
                          listing={runtimes}
                          onPress={() => agent.set(item().id)}
                        />
                      )}
                    </Each>
                  </SmoothScroll>
                </If>
              </If>
              <If when={current() === "Machines"}>
                <Machines
                  machines={machines()}
                  layout={props.layout}
                  onTask={props.onTask}
                  onConversation={props.onConversation}
                  onBack={() => section.set(undefined)}
                />
              </If>
              <If when={current() === "Logs"}>
                <LogsSettings
                  layout={props.layout}
                  preferredMachineId={scope.selected()?.id}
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
                <RemoteAccessSettings phone={phone()} />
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
                <PluginsSettings />
              </If>
              <If when={current() === "Runtimes"}>
                <SmoothScroll style={grow} scrollbar={false}>
                  <RuntimeList
                    machineId={scope.selected()?.id}
                    listing={runtimes}
                    phone={phone()}
                  />
                </SmoothScroll>
              </If>
              <If when={current() === "Tasks"}>
                <TaskSettings />
              </If>
              <If when={current() === "Memory"}>
                <MemoryPage phone={phone()} />
              </If>
              <If when={current() === "Chats"}>
                <ChatSettings />
              </If>
              <If when={current() === "Quick messages"}>
                <QuickMessagesSettings
                  layout={props.layout}
                  onBack={() => section.set(undefined)}
                />
              </If>
              <If when={current() === "Workspaces"}>
                <WorkspaceSettings
                  machineId={scope.selected()?.id}
                  phone={phone()}
                />
              </If>
              <If when={current() === "Archived"}>
                <ArchiveSettings phone={phone()} />
              </If>
              <If when={current() === "Usage"}>
                <UsageSettings
                  machineId={scope.selected()?.id}
                  phone={phone()}
                />
              </If>
              <If when={current() === "Notifications"}>
                <NotificationSettings />
              </If>
              <If when={current() === "Appearance"}>
                <Appearance
                  phone={phone()}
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
              <If when={current() === "Update"}>
                <UpdateSettings layout={props.layout} />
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
              value() === "new" && scope.includes("Agents")
                ? scope.selected()?.id
                : undefined
            }
            onCreated={(made) => {
              if (scope.selected())
                scope.select(made.machineId ?? host.primaryId());
            }}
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
                        {settingsGroup(current(), scope)}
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
          >
            <If when={section() === "Appearance"}>
              <View style={{ flex: 1 }} />
              <Badge label={summary("Appearance").text} icon="palette" />
            </If>
          </Header>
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
