import { MemoryPanel } from "../chat/memory-panel";
import { RuntimeButton } from "./agents/runtime";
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
  Field,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { ToggleSwitch } from "../../ui/selection-controls";
import { space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { machineOfAgent } from "../../services/agent-machine";
import { useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import { SettingGroup, SettingRow, settingTriggerStyle } from "../../ui";
import { SettingsPageContainer } from "./layout";

const service = (choice: MemoryProvider): string =>
  choice === "sqlite"
    ? uiText("memorySqlite")
    : uiText(choice === "mastra" ? "memoryLocal" : "memoryCloud");

export function MemoryPage(props: {
  phone?: boolean;
  header?: JSX.Element;
}): JSX.Element {
  const host = useHost();
  const saving = signal(false);
  const testing = signal(false);
  const tested = signal<boolean | undefined>();
  const key = signal("");
  const current = (): MemorySettings | undefined =>
    host.section<MemorySettings>("conversations", "memory");
  const cloud = (): boolean => current()?.provider === "everos";
  const sqlite = (): boolean => current()?.provider === "sqlite";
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
  const choices = (): MemoryProvider[] =>
    host.can("conversations.searchMemory")
      ? ["mastra", "everos", "sqlite"]
      : ["mastra", "everos"];
  const ready = (): boolean =>
    sqlite()
      ? true
      : cloud()
        ? current()?.hasKey === true
        : Boolean(selected());
  const busy = (): boolean => saving() || testing();
  async function save(change: MemoryChange): Promise<void> {
    if (busy()) {
      return;
    }
    saving.set(true);
    tested.set(undefined);
    try {
      await host.action(async () => {
        await host.call("conversations", "setMemory", change);
        key.set("");
      });
    } finally {
      saving.set(false);
    }
  }
  async function test(): Promise<void> {
    const value = current();
    if (!value || busy()) {
      return;
    }
    testing.set(true);
    tested.set(undefined);
    try {
      const result = await host.action(async () => {
        const answer = await host.call("conversations", "testMemory", {
          provider: value.provider,
          ...(!sqlite() && !cloud() && value.agentId !== null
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
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <SettingsPageContainer phone={props.phone}>
        {props.header}
        <SettingGroup title={uiText("memoryConfigGroup")}>
          <SettingRow name={uiText("memoryEnable")} hint={uiText("memoryHelp")}>
            <ToggleSwitch
              label={uiText("memoryEnable")}
              checked={current()?.enabled === true}
              disabled={
                busy() ||
                (current()?.enabled !== true &&
                  (!ready() || Boolean(key().trim())))
              }
              onChange={(enabled) => void save({ enabled })}
            />
          </SettingRow>
          <SettingRow
            wide
            name={uiText("memoryProvider")}
            hint={uiText("memorySwitch")}
          >
            <ActionMenu
              label={uiText("memoryProvider")}
              value={service(current()?.provider ?? "mastra")}
              triggerStyle={settingTriggerStyle()}
            >
              <Each of={choices()}>
                {(choice) => (
                  <ActionItem
                    label={service(choice())}
                    checked={choice() === current()?.provider}
                    onSelect={() => {
                      if (choice() !== current()?.provider) {
                        void save({ provider: choice(), enabled: false });
                      }
                    }}
                  />
                )}
              </Each>
            </ActionMenu>
          </SettingRow>
          <If when={!cloud() && !sqlite()}>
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
                                void save({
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
                  disabled={saving()}
                  onSelect={(agentId) => void save({ agentId, enabled: false })}
                />
              </If>
            </SettingRow>
          </If>
          <If when={sqlite()}>
            <SettingRow
              wide
              name={uiText("memorySqlite")}
              hint={uiText("memorySqliteHint")}
            >
              <Label variant="small" tone="muted">
                {uiText("memoryReady")}
              </Label>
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
                      disabled={busy()}
                      onPress={() => void save({ apiKey: "", enabled: false })}
                    />
                  </If>
                  <Button
                    label={uiText("memoryKeySave")}
                    disabled={!key().trim() || busy()}
                    onPress={() =>
                      void save({ apiKey: key().trim(), enabled: false })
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
                disabled={busy() || (!ready() && !(cloud() && key().trim()))}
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
        <If
          when={
            current()?.enabled === false && host.can("conversations.readMemory")
              ? host.section<GlobalLeaderView | null>(
                  "conversations",
                  "globalLeader",
                )?.conversationId
              : undefined
          }
        >
          {(id) => (
            <View style={{ paddingHorizontal: space[16] }}>
              <MemoryPanel id={id()} scope="personal" phone={!!props.phone} />
            </View>
          )}
        </If>
      </SettingsPageContainer>
    </SmoothScroll>
  );
}
