import { RuntimeButton } from "../settings/agents/runtime";
import type {
  AgentView,
  ConversationInfo,
  GlobalLeaderView,
} from "@yuki/client-contracts";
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
import { unsupportedLeader } from "../../services/leader";
import { leaderRefusal } from "../../services/leader-refusal";
import { problemText } from "../../services/problem-text";
import { WarningLine } from "../../ui";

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
  /**
   * The agent the host passed over on first setup, as one that cannot be a Leader: its runtime
   * takes no restriction. Said here, under what the page already offers to choose or make one;
   * nothing is chosen in its place.
   */
  const passedOver = signal<AgentView | undefined>(undefined);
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
      passedOver.set(undefined);
    } catch (problem) {
      const refused = leaderRefusal(problem);
      if (refused?.code === "global_leader_required")
        passedOver.set(
          refused.agentId === undefined
            ? undefined
            : host.agent(refused.agentId),
        );
      else failure.set(problemText(problem, host.names));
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
          testID="global-leader-home-card"
          style={{ width: "100%", maxWidth: dialogWidth.lg, gap: space[12] }}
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
            <If when={passedOver()}>
              {(one) => (
                <WarningLine
                  outline
                  text={uiText("leaderPassedOver", { name: one().name })}
                />
              )}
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

/** Only another free chat may offer to become the global entry. */
export function canSetLeader(
  host: ReturnType<typeof useHost>,
  info?: ConversationInfo,
) {
  return (
    !!info &&
    !info.archived &&
    host.can("conversations.setGlobalLeader") &&
    host.section<GlobalLeaderView | null>("conversations", "globalLeader")
      ?.conversationId !== info.id
  );
}

/**
 * Make this free chat the global entry: its own agent would be the Leader. One the host says
 * cannot be (the host's `canLead`) is not offered, the reason said under the button, and nothing
 * is chosen for the person.
 */
export function SetLeaderButton(props: {
  info?: ConversationInfo;
  phone?: boolean;
}) {
  const host = useHost();
  const busy = signal(false);
  // The agent the entry would have is the one this chat is with (its steward, as the host reads it).
  const noLeader = () =>
    unsupportedLeader(host.agent(props.info?.stewardId ?? undefined));
  function set() {
    const conversationId = props.info?.id;
    if (
      !conversationId ||
      busy() ||
      noLeader() ||
      !canSetLeader(host, props.info)
    )
      return;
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
      style={{
        paddingHorizontal: props.phone ? space[16] : space[12],
        paddingVertical: space[8],
        gap: space[4],
      }}
    >
      <Button
        label={uiText("globalLeaderSet")}
        tone="ghost"
        labelTone="muted"
        size={props.phone ? control.touch : control.sm}
        busy={busy()}
        disabled={
          !host.conversation(props.info?.id) || noLeader() !== undefined
        }
        onPress={set}
      />
      <If when={noLeader()}>
        {(one) => (
          <WarningLine
            outline
            text={uiText("leaderUnsupportedDoor", { name: one().name })}
          />
        )}
      </If>
    </View>
  );
}
