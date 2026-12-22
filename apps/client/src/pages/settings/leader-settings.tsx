import type { GlobalLeaderView } from "@yuki/client-contracts";
import { signal, View } from "nsh";
import { Button, Field, grow, Label, SmoothScroll } from "../../components";
import { space } from "../../components/tokens";
import { localizedText, uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { unsupportedLeader } from "../../services/leader";
import { WarningLine } from "../../ui";
import { RuntimeButton } from "./agents/runtime";

const instructionsHeight = 160;
export function LeaderSettings(props: { phone: boolean }) {
  const host = useHost();
  follow(() => "conversations");
  const leader = () =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader");
  const saved = () =>
    host.section<string>("conversations", "leaderInstructions") ?? "";
  const draft = signal<string | undefined>();
  const busy = signal(false);
  async function change(agentId: string) {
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
  async function save() {
    const instructions = draft();
    if (instructions === undefined) return;
    busy.set(true);
    const ok = await host.action(() =>
      host.call("conversations", "setLeaderInstructions", { instructions }),
    );
    if (ok && draft() === instructions) draft.set(undefined);
    busy.set(false);
  }
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <View style={{ padding: space[16], gap: space[12] }}>
        <Label>{localizedText("Default Leader", "默认 Leader")}</Label>
        <View style={{ alignItems: "flex-start" }}>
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
                text={uiText("leaderUnsupportedChosen", { name: one().name })}
              />
            )}
          </If>
        </View>
        <Label tone="muted" variant="small">
          {localizedText(
            "Projects follow this configuration unless you choose another in project settings.",
            "项目默认跟随此配置，可在项目设置中单独指定。",
          )}
        </Label>
        <If when={host.can("conversations.setLeaderInstructions")}>
          <Label>{uiText("instructions")}</Label>
          <Field
            multiline
            label={uiText("instructions")}
            value={draft() ?? saved()}
            onChange={draft.set}
            style={{ height: instructionsHeight, padding: space[12] }}
          />
          <Label tone="muted" variant="small">
            {localizedText(
              "Applied to Leader turns at home and in projects. Workers use their own instructions and task brief.",
              "适用于首页和项目中的 Leader。Worker 使用自身指令和任务要求。",
            )}
          </Label>
          <View style={{ alignItems: "flex-end" }}>
            <Button
              label={uiText("save")}
              tone="primary"
              busy={busy()}
              disabled={busy() || draft() === undefined || draft() === saved()}
              onPress={() => void save()}
            />
          </View>
        </If>
      </View>
    </SmoothScroll>
  );
}
