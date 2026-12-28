import {
  type GlobalLeaderView,
  type LeaderProfile,
  leaderNameLimit,
} from "@yuki/client-contracts";
import { type JSX, signal, View } from "nsh";

import { LeaderAvatar } from "../../components/leader-avatar";
import { avatarOf } from "../../components/avatar-custom";
import { AvatarButtons } from "./agents/avatar";
import { localizedText, uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { unsupportedLeader } from "../../services/leader";
import {
  avatar,
  control,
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

const nameFieldWidth = 280;
const instructionsHeight = 160;

function LeaderProfileSettings(props: {
  phone: boolean;
  profile: LeaderProfile;
}): JSX.Element {
  const host = useHost();
  const draft = signal<string | undefined>();
  const busy = signal(false);
  const name = (): string => draft() ?? props.profile.name;
  const changed = (): boolean => name().trim() !== props.profile.name;
  const label = localizedText("Display name", "显示名");
  async function save(patch: Partial<LeaderProfile>): Promise<void> {
    if (busy()) {
      return;
    }
    busy.set(true);
    const saved = await host.action(async () => {
      await host.call("conversations", "setLeaderProfile", patch);
      return true;
    });
    if (saved === true && patch.name !== undefined && draft() === patch.name) {
      draft.set(undefined);
    }
    busy.set(false);
  }
  function saveName(): void {
    if (changed()) {
      void save({ name: name() });
    }
  }
  return (
    <SettingGroup title={localizedText("Leader profile", "Leader 资料")}>
      <SettingRow wide name={localizedText("Avatar", "头像")}>
        <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
          <LeaderAvatar seed={props.profile.avatarSeed} size={avatar.xl} />
          <AvatarButtons
            kind={avatarOf(props.profile.avatarSeed).kind}
            phone={props.phone}
            disabled={busy()}
            onPick={(avatarSeed) => void save({ avatarSeed })}
            onRestore={() => void save({ avatarSeed: "" })}
          />
        </View>
      </SettingRow>
      <SettingRow
        wide
        name={label}
        hint={localizedText(
          "Leave blank to use Leader.",
          "留空时显示 Leader。",
        )}
      >
        <View
          style={{
            ...row,
            gap: space[8],
            width: props.phone ? "100%" : nameFieldWidth,
          }}
        >
          <Field
            label={label}
            placeholder={uiText("globalLeader")}
            maxLength={leaderNameLimit}
            value={name()}
            onChange={(value) => {
              draft.set(value);
            }}
            onSubmit={saveName}
            style={{ flex: 1, minWidth: 0 }}
          />
          <Button
            label={localizedText("Save name", "保存名字")}
            disabled={busy() || !changed()}
            size={props.phone ? control.touch : control.md}
            onPress={saveName}
          />
        </View>
      </SettingRow>
    </SettingGroup>
  );
}

export function LeaderSettings(props: {
  phone: boolean;
  header?: JSX.Element;
}): JSX.Element {
  const host = useHost();
  follow(() => "conversations");
  const profile = (): LeaderProfile | null | undefined =>
    host.can("conversations.setLeaderProfile")
      ? host.section("conversations", "leaderProfile")
      : undefined;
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
        <If when={profile() === null}>
          <WarningLine
            outline
            text={localizedText(
              "Could not read the Leader profile. Editing is disabled.",
              "无法读取 Leader 资料，已暂停编辑。",
            )}
          />
        </If>
        <If when={profile()}>
          {(savedProfile) => (
            <LeaderProfileSettings
              phone={props.phone}
              profile={savedProfile()}
            />
          )}
        </If>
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
