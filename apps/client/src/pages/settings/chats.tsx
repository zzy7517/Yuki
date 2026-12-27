import { RuntimeButton } from "./agents/runtime";
import {
  type AgentView,
  type ChatNamingMode,
  type ChatNamingSettings,
  type ConversationArgs,
  type ConversationResults,
  type MachineView,
  CHAT_NAMING_MODES,
} from "@yuki/client-contracts";

import { keymap, signal, View, type JSX } from "nsh";

import { EmptyState } from "../../components/empty-state";

import { localizedText, uiText } from "../../i18n";
import { machineOfAgent } from "../../services/agent-machine";
import { useHost } from "../../services/host";
import {
  SettingGroup,
  SettingRow,
  settingTriggerStyle,
  ActionItem,
  ActionMenu,
  Button,
  grow,
  Label,
  row,
  Screen,
  SmoothScroll,
  space,
  ToggleSwitch,
} from "../../ui";
import { shortcuts } from "../../ui/behaviors";

import { SettingsPageContainer } from "./layout";
import { emptyStyle } from "./section";

/** Global reply style and title preferences. The chosen title agent may run on another machine. */
export function ChatSettings(
  props: { phone?: boolean; header?: JSX.Element } = {},
): JSX.Element {
  const host = useHost();
  const saving = signal(false);
  const trying = signal(false);
  const tried = signal<ConversationResults["tryTitle"] | undefined>();
  const supported = (): boolean => host.can("conversations.setSettings");
  const settings = (): ChatNamingSettings =>
    host.section<ChatNamingSettings>("conversations", "settings") ?? {
      mode: "session",
      agentId: null,
      model: null,
    };
  const mode = (): "off" | "derived" | "session" | "refined" => settings().mode;
  const agents = (): AgentView[] => host.people();
  const primaryId = (): string | undefined =>
    host.list<MachineView>("machines").find((one) => one.kind === "primary")
      ?.id;
  /** An agent as the list names it: what it is called, and the machine it runs on. */
  const agentLabel = (agent: AgentView): string => {
    const machine = host.names.machine?.(
      machineOfAgent(agent, primaryId()) ?? "",
    );
    return machine === undefined || machine === ""
      ? agent.name
      : `${agent.name} · ${machine}`;
  };
  const chosenAgent = (): AgentView | undefined =>
    host.agent(settings().agentId);
  const modeLabel = (value: ChatNamingMode): string => {
    switch (value) {
      case "off":
        return uiText("chatNamingModeOff");
      case "session":
        return uiText("chatNamingModeSession");
      case "derived":
        return uiText("chatNamingModeDerived");
      case "refined":
        return uiText("chatNamingModeRefined");
    }
  };
  async function save(change: ConversationArgs["setSettings"]): Promise<void> {
    if (saving()) {
      return;
    }
    saving.set(true);
    if (change.adhdMode === undefined) {
      tried.set(undefined);
    }
    await host.action(() => host.call("conversations", "setSettings", change));
    saving.set(false);
  }
  async function tryOnce(): Promise<void> {
    const agent = chosenAgent();
    if (trying() || agent === undefined) {
      return;
    }
    trying.set(true);
    tried.set(undefined);
    const answer = await host.action(() =>
      host.call("conversations", "tryTitle", {
        agentId: agent.id,
      }),
    );
    tried.set(answer);
    trying.set(false);
  }
  /** How long it took, as §13 says a short wait is said: milliseconds under a second. */
  const took = (ms: number): string =>
    ms < 1000
      ? uiText("chatNamingTookMs", { ms: String(Math.round(ms)) })
      : uiText("chatNamingTookSeconds", { seconds: (ms / 1000).toFixed(1) });
  /** The last try's outcome, beside the button, with how long it took. */
  const triedLabel = ():
    | { text: string; tone: "muted" | "red" }
    | undefined => {
    const answer = tried();
    if (answer === undefined) {
      return undefined;
    }
    const time = took(answer.elapsedMs);
    if (answer.title !== null) {
      return {
        text: `${uiText("chatNamingTryTitle", { title: answer.title })} · ${time}`,
        tone: "muted",
      };
    }
    // The turn failed (the agent could not be asked, ran out of time, or failed): said as one,
    // and why is said under the name (`triedWhy`).
    if (answer.error !== undefined && answer.error !== "") {
      return {
        text: `${uiText("chatNamingFailed")} · ${time}`,
        tone: "red",
      };
    }
    return {
      text: `${uiText("chatNamingTryEmpty")} · ${time}`,
      tone: "muted",
    };
  };
  /** Why the last try failed, in red under the name in the hint's place while it stands. */
  const triedWhy = (): string | undefined => {
    const answer = tried();
    return answer !== undefined &&
      answer.title === null &&
      answer.error !== undefined &&
      answer.error !== ""
      ? answer.error
      : undefined;
  };
  // On a phone the button and what it said stand under the name, across the row.
  const layout = Screen();
  const phone = (): boolean => props.phone ?? layout() === "phone";
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <SettingsPageContainer phone={phone()}>
        {props.header}
        <If
          when={
            host.can("conversations.suggestReply") &&
            host.can("conversations.setReplySuggestions")
          }
        >
          <SettingGroup>
            <SettingRow
              name={uiText("chatReplySuggestions")}
              hint={uiText("chatReplySuggestionsHint", {
                key: keymap.label(shortcuts.acceptSuggestion),
              })}
            >
              <ToggleSwitch
                label={uiText("chatReplySuggestions")}
                checked={
                  host.section("conversations", "replySuggestions") === true
                }
                onChange={(enabled) =>
                  void host.action(() =>
                    host.call("conversations", "setReplySuggestions", {
                      enabled,
                    }),
                  )
                }
              />
            </SettingRow>
          </SettingGroup>
        </If>
        <If when={!supported()}>
          <EmptyState
            size="page"
            width="narrow"
            style={emptyStyle}
            status={host.state().ops.length ? "error" : "loading"}
            loading={uiText("loadingEllipsis")}
            error={{
              title: uiText("chatsUnsupported"),
              description: uiText("loadFailedUnsupported"),
            }}
            empty={{ title: uiText("chatsUnsupported") }}
          />
        </If>
        <If when={supported()}>
          <If when={settings().adhdMode !== undefined}>
            <SettingGroup title={uiText("replyStyle")}>
              <SettingRow
                name={uiText("adhdMode")}
                hint={uiText("adhdModeHint")}
              >
                <ToggleSwitch
                  label={uiText("adhdMode")}
                  checked={settings().adhdMode === true}
                  disabled={saving()}
                  onChange={(adhdMode) => void save({ adhdMode })}
                />
              </SettingRow>
            </SettingGroup>
          </If>
          <SettingGroup title={uiText("chatNaming")}>
            <SettingRow
              wide
              name={uiText("chatNamingMode")}
              hint={uiText("chatNamingModeHint")}
            >
              <ActionMenu
                label={uiText("chatNamingMode")}
                value={modeLabel(mode())}
                triggerStyle={settingTriggerStyle()}
              >
                <Each of={[...CHAT_NAMING_MODES]}>
                  {(choice) => (
                    <ActionItem
                      label={modeLabel(choice())}
                      checked={choice() === mode()}
                      onSelect={() => {
                        if (choice() !== mode()) {
                          void save({ mode: choice() });
                        }
                      }}
                    />
                  )}
                </Each>
              </ActionMenu>
            </SettingRow>
            <SettingRow
              wide
              name={
                host.can("agents.resolveRuntime")
                  ? localizedText("Title runtime", "标题生成配置")
                  : uiText("chatNamingAgent")
              }
              hint={
                mode() === "session"
                  ? uiText("chatNamingFallbackHint")
                  : uiText("chatNamingAgentHint")
              }
            >
              <If
                when={host.can("agents.resolveRuntime")}
                else={
                  <ActionMenu
                    label={uiText("chatNamingAgent")}
                    value={
                      chosenAgent()
                        ? agentLabel(chosenAgent()!)
                        : uiText("chatNamingAgentNone")
                    }
                    triggerStyle={settingTriggerStyle()}
                  >
                    <ActionItem
                      label={uiText("chatNamingAgentNone")}
                      checked={settings().agentId === null}
                      onSelect={() => {
                        if (settings().agentId !== null) {
                          void save({ agentId: null });
                        }
                      }}
                    />
                    <Each of={agents()}>
                      {(agent) => (
                        <ActionItem
                          label={agentLabel(agent())}
                          checked={agent().id === settings().agentId}
                          onSelect={() => {
                            if (agent().id !== settings().agentId) {
                              void save({ agentId: agent().id });
                            }
                          }}
                        />
                      )}
                    </Each>
                  </ActionMenu>
                }
              >
                <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
                  <RuntimeButton
                    current={settings().agentId}
                    phone={phone()}
                    disabled={saving()}
                    onSelect={(agentId) => void save({ agentId })}
                  />
                  <If when={settings().agentId}>
                    <Button
                      tone="ghost"
                      label={uiText("chatNamingAgentNone")}
                      disabled={saving()}
                      onPress={() => void save({ agentId: null })}
                    />
                  </If>
                </View>
              </If>
            </SettingRow>
            <SettingRow
              wide
              name={uiText("chatNamingTry")}
              hint={uiText("chatNamingTryHint")}
              error={triedWhy()}
            >
              <View style={{ ...row, gap: space[12], flexWrap: "wrap" }}>
                <Button
                  label={
                    trying()
                      ? uiText("chatNamingTrying")
                      : uiText("chatNamingTry")
                  }
                  tone="plain"
                  busy={trying()}
                  disabled={chosenAgent() === undefined}
                  onPress={() => void tryOnce()}
                />
                <If when={triedLabel()}>
                  {(outcome) => (
                    <Label variant="small" tone={outcome().tone} lines={1}>
                      {outcome().text}
                    </Label>
                  )}
                </If>
              </View>
            </SettingRow>
          </SettingGroup>
        </If>
      </SettingsPageContainer>
    </SmoothScroll>
  );
}
