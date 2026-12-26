import { MemoryPanel } from "../chat/memory-panel";
import { RuntimeButton } from "./agents/runtime";
import { MemoryDocumentBrowser } from "./memory/browser";
import type {
  AgentView,
  GlobalLeaderView,
  MachineView,
  MemoryChange,
  MemoryProvider,
  MemorySettings,
} from "@yuki/client-contracts";
import { type JSX, openUrl, signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  Field,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { StatusDot } from "../../components/status-dot";
import { ToggleSwitch } from "../../ui/selection-controls";
import { space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { machineOfAgent } from "../../services/agent-machine";
import { useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import { SettingGroup, SettingRow, settingTriggerStyle } from "../../ui";
import { SettingsPageContainer } from "./layout";

const LONG_TERM_PROVIDERS: readonly MemoryProvider[] = ["mastra", "everos"];

const service = (choice: MemoryProvider): string =>
  uiText(choice === "mastra" ? "memoryLocal" : "memoryCloud");

export function MemoryPage(props: {
  phone?: boolean;
  header?: JSX.Element;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const savingLongTerm = signal(false);
  const savingLogIndex = signal(false);
  const testing = signal(false);
  const tested = signal<boolean | undefined>();
  const key = signal("");
  const current = (): MemorySettings | undefined =>
    host.section<MemorySettings>("conversations", "memory");
  const provider = (): MemoryProvider =>
    current()?.provider === "everos" ? "everos" : "mastra";
  const cloud = (): boolean => provider() === "everos";
  const supportsLogIndex = (): boolean => current()?.logIndex !== undefined;
  const logIndexEnabled = (): boolean => current()?.logIndex?.enabled === true;
  const logIndexStatus = (): "idle" | "failed" =>
    current()?.logIndex?.status === "failed" ? "failed" : "idle";
  const agents = (): AgentView[] =>
    host
      .people()
      .filter((a) => a.runtime === "claude" || a.runtime === "codex");
  const selected = (): AgentView | undefined =>
    agents().find((a) => a.id === current()?.agentId);
  const label = (agent: AgentView): string => {
    const primary = host
      .list<MachineView>("machines")
      .find((m) => m.kind === "primary")?.id;
    const name = host.names.machine?.(machineOfAgent(agent, primary) ?? "");
    return [
      name,
      runtimeName(agent.runtime),
      agent.model?.replace(/^[^:]+:/u, "") ?? uiText("memoryDefaultModel"),
      agent.thinkingLevel,
      agent.name,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const selectedLabel = (): string => {
    const chosen = selected();
    return chosen ? label(chosen) : uiText("memoryChoose");
  };
  const ready = (): boolean =>
    cloud() ? current()?.hasKey === true : Boolean(selected());
  const longTermBusy = (): boolean => savingLongTerm() || testing();
  async function saveLongTerm(change: MemoryChange): Promise<void> {
    if (longTermBusy()) {
      return;
    }
    savingLongTerm.set(true);
    tested.set(undefined);
    try {
      await host.action(async () => {
        await host.call("conversations", "setMemory", change);
        key.set("");
      });
    } finally {
      savingLongTerm.set(false);
    }
  }
  async function saveLogIndex(enabled: boolean): Promise<void> {
    if (savingLogIndex()) {
      return;
    }
    savingLogIndex.set(true);
    try {
      await host.action(async () => {
        await host.call("conversations", "setMemory", {
          logIndexEnabled: enabled,
        });
      });
    } finally {
      savingLogIndex.set(false);
    }
  }
  async function test(): Promise<void> {
    const value = current();
    if (!value || longTermBusy()) {
      return;
    }
    testing.set(true);
    tested.set(undefined);
    try {
      const result = await host.action(async () => {
        const answer = await host.call("conversations", "testMemory", {
          provider: provider(),
          ...(!cloud() && value.agentId !== null
            ? { agentId: value.agentId }
            : {}),
          ...(cloud() && key().trim() ? { apiKey: key().trim() } : {}),
        });
        return answer.ok;
      });
      tested.set(result ?? false);
    } finally {
      testing.set(false);
    }
  }
  const status = (): string => {
    switch (current()?.status) {
      case "failed":
        return uiText("memoryFailed");
      case "offline":
        return uiText("memoryOffline");
      case "working":
        return uiText("memoryWorking");
      case "idle":
      case undefined:
        break;
    }
    return (current()?.pending ?? 0) > 0
      ? uiText("memoryBacklog", { count: current()?.pending ?? 0 })
      : "";
  };
  const logIndexHint = (): string => {
    if (!logIndexEnabled()) return uiText("memoryLogIndexPausedHint");
    return uiText(
      logIndexStatus() === "failed"
        ? "memoryLogIndexFailedHint"
        : "memoryLogIndexActiveHint",
    );
  };
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <SettingsPageContainer
        phone={props.phone}
        wide={host.can("memory.overview")}
      >
        {props.header}
        <SettingGroup
          title={uiText("memoryConfigGroup")}
          testID="memory-long-term-group"
        >
          <SettingRow name={uiText("memoryEnable")} hint={uiText("memoryHelp")}>
            <ToggleSwitch
              label={uiText("memoryEnable")}
              checked={current()?.enabled === true}
              disabled={
                longTermBusy() ||
                (current()?.enabled !== true &&
                  (!ready() || Boolean(key().trim())))
              }
              onChange={(enabled) => void saveLongTerm({ enabled })}
            />
          </SettingRow>
          <SettingRow
            wide
            name={uiText("memoryProvider")}
            hint={uiText("memorySwitch")}
          >
            <ActionMenu
              label={uiText("memoryProvider")}
              value={service(provider())}
              triggerStyle={settingTriggerStyle()}
            >
              <Each of={LONG_TERM_PROVIDERS}>
                {(choice) => (
                  <ActionItem
                    label={service(choice())}
                    checked={choice() === provider()}
                    onSelect={() => {
                      if (choice() !== provider()) {
                        void saveLongTerm({
                          provider: choice(),
                          enabled: false,
                        });
                      }
                    }}
                  />
                )}
              </Each>
            </ActionMenu>
          </SettingRow>
          <If when={!cloud()}>
            <SettingRow
              wide
              name={uiText("memoryModel")}
              hint={uiText("memoryModelHint")}
            >
              <If
                when={host.can("agents.resolveRuntime")}
                else={
                  <If
                    when={agents().length > 0}
                    else={
                      <Label variant="small" tone="muted">
                        {uiText("memoryMissing")}
                      </Label>
                    }
                  >
                    <ActionMenu
                      label={uiText("memoryModel")}
                      value={selectedLabel()}
                      triggerStyle={settingTriggerStyle()}
                    >
                      <Each of={agents()}>
                        {(agent) => (
                          <ActionItem
                            label={label(agent())}
                            checked={current()?.agentId === agent().id}
                            onSelect={() => {
                              if (current()?.agentId !== agent().id) {
                                void saveLongTerm({
                                  agentId: agent().id,
                                  enabled: false,
                                });
                              }
                            }}
                          />
                        )}
                      </Each>
                    </ActionMenu>
                  </If>
                }
              >
                <RuntimeButton
                  phone={props.phone}
                  current={current()?.agentId}
                  memory
                  disabled={savingLongTerm()}
                  onSelect={(agentId) =>
                    void saveLongTerm({ agentId, enabled: false })
                  }
                />
              </If>
            </SettingRow>
          </If>
          <If when={cloud()}>
            <SettingRow
              wide
              name={uiText("memoryKey")}
              hint={uiText("memoryCloudHint")}
            >
              <View style={{ gap: space[8] }}>
                <Field
                  masked
                  label={uiText("memoryKey")}
                  placeholder={uiText(
                    current()?.hasKey === true ? "memoryKeySet" : "memoryKey",
                  )}
                  value={key()}
                  onChange={(text) => {
                    key.set(text);
                    tested.set(undefined);
                  }}
                />
                <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
                  <Button
                    tone="plain"
                    label={uiText("memoryKeyGet")}
                    onPress={() =>
                      void openUrl("https://everos.evermind.ai/api-keys")
                    }
                  />
                  <If when={current()?.hasKey === true && !key()}>
                    <Button
                      tone="plain"
                      label={uiText("memoryKeyClear")}
                      disabled={longTermBusy()}
                      onPress={() =>
                        void saveLongTerm({ apiKey: "", enabled: false })
                      }
                    />
                  </If>
                  <Button
                    label={uiText("memoryKeySave")}
                    disabled={!key().trim() || longTermBusy()}
                    onPress={() =>
                      void saveLongTerm({
                        apiKey: key().trim(),
                        enabled: false,
                      })
                    }
                  />
                </View>
              </View>
            </SettingRow>
          </If>
          <SettingRow
            wide
            name={uiText("memoryTest")}
            hint={current()?.enabled === true ? status() : ""}
          >
            <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
              <Button
                label={uiText(testing() ? "memoryTesting" : "memoryTest")}
                tone="plain"
                busy={testing()}
                disabled={
                  longTermBusy() || (!ready() && !(cloud() && key().trim()))
                }
                onPress={() => void test()}
              />
              <If when={tested() !== undefined}>
                <Label
                  variant="small"
                  tone={tested() === true ? "muted" : "red"}
                >
                  {uiText(
                    tested() === true ? "memoryReady" : "memoryTestError",
                  )}
                </Label>
              </If>
            </View>
          </SettingRow>
        </SettingGroup>
        <If when={supportsLogIndex()}>
          <SettingGroup
            title={uiText("memoryLogIndexGroup")}
            testID="memory-log-index-group"
          >
            <SettingRow
              name={uiText("memoryLogIndexEnable")}
              hint={uiText("memorySqliteHint")}
            >
              <ToggleSwitch
                label={uiText("memoryLogIndexEnable")}
                checked={logIndexEnabled()}
                disabled={savingLogIndex()}
                onChange={(enabled) => void saveLogIndex(enabled)}
              />
            </SettingRow>
            <SettingRow
              name={uiText("memoryLogIndexStatus")}
              hint={logIndexHint()}
              testID="memory-log-index-status"
            >
              <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
                <StatusDot
                  color={
                    !logIndexEnabled()
                      ? c().faint
                      : logIndexStatus() === "failed"
                        ? c().red
                        : c().green
                  }
                  failed={logIndexEnabled() && logIndexStatus() === "failed"}
                />
                <Label
                  variant="small"
                  tone={
                    !logIndexEnabled()
                      ? "faint"
                      : logIndexStatus() === "failed"
                        ? "red"
                        : "mutedInk"
                  }
                  lines={1}
                >
                  {uiText(
                    !logIndexEnabled()
                      ? "memoryLogIndexOff"
                      : logIndexStatus() === "failed"
                        ? "memoryLogIndexFailed"
                        : "memoryLogIndexOn",
                  )}
                </Label>
              </View>
            </SettingRow>
          </SettingGroup>
        </If>
        <If
          when={host.can("memory.overview")}
          else={
            <If
              when={
                current()?.enabled === false &&
                host.can("conversations.readMemory")
                  ? host.section<GlobalLeaderView | null>(
                      "conversations",
                      "globalLeader",
                    )?.conversationId
                  : undefined
              }
            >
              {(id) => (
                <View style={{ paddingHorizontal: space[16] }}>
                  <MemoryPanel
                    id={id()}
                    scope="personal"
                    source="long_term"
                    phone={!!props.phone}
                  />
                </View>
              )}
            </If>
          }
        >
          <MemoryDocumentBrowser phone={props.phone} />
        </If>
      </SettingsPageContainer>
    </SmoothScroll>
  );
}
