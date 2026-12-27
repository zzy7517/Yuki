import type { GlobalLeaderView } from "@yuki/client-contracts";
import { type JSX, signal, View } from "nsh";

import { localizedText, uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { unsupportedLeader } from "../../services/leader";
import {
  SettingCell,
  SettingGroup,
  SettingRow,
  WarningLine,
  Button,
  Field,
  grow,
  Label,
  row,
  SmoothScroll,
  space,
} from "../../ui";
import { RuntimeButton } from "./agents/runtime";
import { SettingsPageContainer } from "./layout";

const instructionsHeight = 160;

export function LeaderSettings(props: {
  phone: boolean;
  header?: JSX.Element;
}): JSX.Element {
  const host = useHost();
  follow(() => "conversations");
  const leader = (): GlobalLeaderView | null | undefined =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader");
  const saved = (): string =>
    host.section<string>("conversations", "leaderInstructions") ?? "";
  const draft = signal<string | undefined>();
  const busy = signal(false);

  async function change(agentId: string): Promise<void> {
    const current = leader();
    busy.set(true);
    await host.action(() =>
      current
        ? host.call("conversations", "switchGlobalLeader", {
            conversationId: current.conversationId,
            previousAgentId: current.agentId,
            agentId,
          })
        : host.call("conversations", "ensureGlobalLeader", { agentId }),
    );
    busy.set(false);
  }

  async function save(): Promise<void> {
    const instructions = draft();
    if (instructions === undefined) {
      return;
    }
    busy.set(true);
    const ok = await host.action(() =>
      host.call("conversations", "setLeaderInstructions", { instructions }),
    );
    if (ok && draft() === instructions) {
      draft.set(undefined);
    }
    busy.set(false);
  }

  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <SettingsPageContainer phone={props.phone}>
        {props.header}
        <SettingGroup title={uiText("leaderDefaultGroup")}>
          <SettingRow
            wide
            name={localizedText("Default Leader", "默认 Leader")}
            hint={localizedText(
              "Projects follow this configuration unless you choose another in project settings.",
              "项目默认跟随此配置，可在项目设置中单独指定。",
            )}
          >
            <View
              style={{
                alignItems: props.phone ? "stretch" : "flex-end",
                gap: space[8],
              }}
            >
              <RuntimeButton
                purpose="leader"
                markRuntime
                markRuntimeId="codex"
                phone={props.phone}
                current={leader()?.agentId}
                disabled={
                  busy() ||
                  !host.can(
                    leader()
                      ? "conversations.switchGlobalLeader"
                      : "conversations.ensureGlobalLeader",
                  )
                }
                onSelect={(id) => void change(id)}
              />
              <If when={unsupportedLeader(host.agent(leader()?.agentId))}>
                {(one) => (
                  <WarningLine
                    outline
                    text={uiText("leaderUnsupportedChosen", {
                      name: one().name,
                    })}
                  />
                )}
              </If>
            </View>
          </SettingRow>
        </SettingGroup>
        <If when={host.can("conversations.setLeaderInstructions")}>
          <SettingGroup title={uiText("instructions")}>
            <SettingCell
              style={{
                paddingHorizontal: space[16],
                paddingVertical: space[12],
                gap: space[12],
              }}
            >
              <Field
                multiline
                label={uiText("instructions")}
                value={draft() ?? saved()}
                onChange={draft.set}
                style={{ height: instructionsHeight, padding: space[12] }}
              />
              <View
                style={{
                  ...row,
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: space[12],
                  flexWrap: "wrap",
                }}
              >
                <Label
                  tone="muted"
                  variant="small"
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {localizedText(
                    "Applied to Leader turns at home and in projects. Workers use their own instructions and task brief.",
                    "适用于首页和项目中的 Leader。Worker 使用自身指令和任务要求。",
                  )}
                </Label>
                <Button
                  label={uiText("save")}
                  tone="primary"
                  busy={busy()}
                  disabled={
                    busy() || draft() === undefined || draft() === saved()
                  }
                  onPress={() => void save()}
                />
              </View>
            </SettingCell>
          </SettingGroup>
        </If>
      </SettingsPageContainer>
    </SmoothScroll>
  );
}
