/*
 * A Leader that cannot be one. The host opens a Leader session confined to its own tools, and a
 * runtime it cannot so confine (Mistral Vibe) is refused as a Leader. One so chosen was saved
 * before the host said so, or by an older client. Nothing is switched for the person: the chat
 * that Leader would answer says what is wrong, with the way to choose another.
 */
import { Label, space, weight } from "../../ui";
import { RuntimeButton } from "../settings/agents/runtime";
import type { AgentView, GlobalLeaderView } from "@yuki/client-contracts";
import { type JSX, signal, View } from "nsh";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { unsupportedLeader } from "../../services/leader";
import { runtimeName } from "../../services/machine-refusal";
import { Notice } from "./chat-notice";

/**
 * The strip that says the Leader of the chat cannot be one, and why: the control that chooses
 * another is given by the chat.
 */
export function LeaderUnsupported(props: {
  agent: AgentView;
  phone: boolean;
  testID: string;
  /** The control that chooses another Leader. */
  children?: JSX.Element;
}): JSX.Element {
  return (
    <Notice phone={props.phone} testID={props.testID}>
      <View
        style={{
          flex: props.phone ? undefined : 1,
          minWidth: 0,
          gap: space[4],
        }}
      >
        <Label variant="small" weight={weight.strong} lines={2}>
          {uiText("leaderUnsupportedTitle", { name: props.agent.name })}
        </Label>
        <Label variant="caption" lines={3}>
          {uiText("leaderUnsupportedBody", {
            runtime: runtimeName(props.agent.runtime),
          })}
        </Label>
      </View>
      {props.children}
    </Notice>
  );
}

/** The home's Leader cannot be one: said above its chat, and changed from there. */
export function HomeLeaderUnsupported(props: { phone: boolean }): JSX.Element {
  const host = useHost();
  const leader = (): GlobalLeaderView | null | undefined =>
    host.section<GlobalLeaderView | null>("conversations", "globalLeader");
  const busy = signal(false);
  async function change(agentId: string): Promise<void> {
    const current = leader();
    if (busy() || current == null || agentId === current.agentId) {
      return;
    }
    busy.set(true);
    await host.action(() =>
      host.call("conversations", "switchGlobalLeader", {
        conversationId: current.conversationId,
        previousAgentId: current.agentId,
        agentId,
      }),
    );
    busy.set(false);
  }
  return (
    <If when={unsupportedLeader(host.agent(leader()?.agentId))}>
      {(one) => (
        <LeaderUnsupported
          phone={props.phone}
          testID="home-notice-leader-runtime"
          agent={one()}
        >
          <If when={host.can("conversations.switchGlobalLeader")}>
            <RuntimeButton
              purpose="leader"
              phone={props.phone}
              current={one().id}
              disabled={busy()}
              onSelect={(id) => void change(id)}
            />
          </If>
        </LeaderUnsupported>
      )}
    </If>
  );
}
