import { RuntimeButton } from "../settings/agents/runtime";
import type { ConversationInfo, GlobalLeaderView } from "@eta/client-contracts";
import { showToast } from "../../components/toast";
import type { ViewRef } from "nsh";
import type { Layout } from "../../components";
import { effect, signal, untracked, View } from "nsh";
import {
  Button,
  colors,
  dialogWidth,
  grow,
  Header,
  Label,
} from "../../components";
import { LeaderSelect } from "../../components/leader-select";
import { control, icon, space } from "../../components/tokens";
import { localizedText, uiText, useText } from "../../i18n";
import { RailButton } from "../../navigation/rail-controls";
import { useHost } from "../../services/host";
import { refusalCode } from "../../services/leader-refusal";
import { problemText } from "../../services/problem-text";

/** The host decides whether it can pick a local Leader. The conversations subscription
 * opens the resulting chat only while this page is still selected, even on another device. */
export function GlobalLeaderHome(props: {
  layout: Layout;
  onBack?: () => void;
  onExpandList?: () => void;
  attachExpandList?: (node: ViewRef | null) => void;
  onCreateAgent: (choose: (id: string) => void) => void;
}) {
  const host = useHost();
  const text = useText();
  const c = colors();
  const busy = signal(false);
  const failure = signal("");
  const runtime = () => host.can("agents.resolveRuntime");
  const choose = signal(false);
  const ready = () =>
    host.state().status === "open" && !!host.state().targets.agents;
  async function ensure(agentId?: string) {
    if (busy()) return;
    busy.set(true);
    failure.set("");
    try {
      await host.call(
        "conversations",
        "ensureGlobalLeader",
        agentId ? { agentId } : {},
      );
    } catch (problem) {
      if (refusalCode(problem) !== "global_leader_required")
        failure.set(problemText(problem, host.names));
      choose.set(true);
    } finally {
      busy.set(false);
    }
  }
  let attempted = false;
  effect(() => {
    if (runtime() || attempted || !ready() || !host.people().length) return;
    attempted = true;
    untracked(() => void ensure());
  });
  const phone = () => props.layout === "phone";
  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <Header
        title={uiText("globalLeader")}
        layout={props.layout}
        onBack={props.onBack}
        leading={
          props.onExpandList ? (
            <RailButton
              label={text("expandSidebar")}
              icon="sidebar"
              size={control.md}
              iconSize={icon.md}
              expanded={false}
              attach={props.attachExpandList}
              onPress={() => props.onExpandList?.()}
            />
          ) : undefined
        }
      />
      <View
        style={{
          ...grow,
          justifyContent: "center",
          alignItems: "center",
          padding: space[24],
        }}
      >
        <View
          style={{ width: "100%", maxWidth: dialogWidth.sm, gap: space[12] }}
        >
          <If
            when={ready() && (runtime() || choose() || !host.people().length)}
            else={<Label tone="muted">{uiText("globalLeaderOpening")}</Label>}
          >
            <Label variant="subtitle">
              {runtime()
                ? localizedText("Configure Leader", "配置 Leader")
                : uiText("globalLeaderChoose")}
            </Label>
            <Label tone="muted">
              {runtime()
                ? uiText("globalLeaderGreeting")
                : uiText("globalLeaderScope")}
            </Label>
            <If when={failure()}>
              <Label tone="red">{failure()}</Label>
            </If>
            <If when={runtime()}>
              <RuntimeButton
                purpose="leader"
                phone={phone()}
                disabled={busy()}
                onSelect={(id) => void ensure(id)}
              />
            </If>
            <If when={!runtime()}>
              <If when={host.people().length}>
                <LeaderSelect
                  value={undefined}
                  machineId={undefined}
                  candidates={host.people}
                  accessibilityLabel={uiText("globalLeaderChoose")}
                  triggerStyle={{
                    height: phone() ? control.touch : control.md,
                  }}
                  disabled={busy()}
                  onChange={(id) => void ensure(id)}
                />
              </If>
              <Button
                label={uiText("leaderNewAgent")}
                icon="plus"
                tone={host.people().length ? "ghost" : "primary"}
                size={phone() ? control.touch : control.md}
                disabled={busy()}
                onPress={() => {
                  attempted = true;
                  choose.set(true);
                  props.onCreateAgent((id) => void ensure(id));
                }}
              />
            </If>
          </If>
        </View>
      </View>
    </View>
  );
}

/**
 * A free chat as the global Leader's door: the one chat whose agent coordinates across
 * projects. Set and unset from here; which chat is the door is said while another one is.
 */
export function GlobalLeaderSetting(props: {
  info?: ConversationInfo;
  phone?: boolean;
}) {
  const host = useHost();
  const c = colors();
  const busy = signal(false);
  const leader = () =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader");
  const mine = () => !!leader() && leader()?.conversationId === props.info?.id;
  const home = () => host.can("conversations.ensureGlobalLeader");
  const description = () => {
    const current = leader();
    if (!current) return uiText("globalLeaderEntry");
    const agent = host.agent(current.agentId)?.name ?? uiText("agent");
    return home()
      ? uiText("globalLeaderAgent", { name: agent })
      : uiText("globalLeaderIs", {
          name: host.conversation(current.conversationId)?.name ?? agent,
        });
  };
  const can = () => host.can("conversations.setGlobalLeader");
  function set(conversationId: string | null) {
    if (busy() || !can()) return;
    busy.set(true);
    void host
      .call("conversations", "setGlobalLeader", { conversationId })
      .catch((problem: unknown) => {
        showToast({
          title: uiText("globalLeaderFailed"),
          body: problemText(problem, host.names),
          tone: "red",
        });
      })
      .finally(() => busy.set(false));
  }
  return (
    <View
      testID="global-leader-row"
      style={{
        paddingHorizontal: props.phone ? space[16] : space[12],
        paddingVertical: space[8],
        gap: space[8],
        borderBottomWidth: 1,
        borderColor: c().border,
      }}
    >
      <Label variant="caption" tone="muted">
        {description()}
      </Label>
      <If when={can() && !props.info?.archived}>
        <View>
          <Button
            label={uiText(mine() ? "globalLeaderUnset" : "globalLeaderSet")}
            tone="ghost"
            labelTone="muted"
            size={props.phone ? control.touch : control.sm}
            busy={busy()}
            disabled={!mine() && !host.conversation(props.info?.id)}
            onPress={() => set(mine() ? null : (props.info?.id ?? null))}
          />
        </View>
      </If>
    </View>
  );
}
