import { leaderName } from "../../services/leader";
import { RuntimeButton } from "../settings/agents/runtime";
import type { AgentView } from "@yuki/client-contracts";
import { type ViewRef, effect, signal, untracked, View, type JSX } from "nsh";

import { LeaderSelect } from "../../components/leader-select";

import { localizedText, uiText, useText } from "../../i18n";
import { RailButton } from "../../navigation/rail-controls";
import { useHost } from "../../services/host";
import { leaderRefusal } from "../../services/leader-refusal";
import { problemText } from "../../services/problem-text";
import {
  WarningLine,
  type Layout,
  Button,
  colors,
  dialogWidth,
  grow,
  Header,
  Label,
  control,
  icon,
  space,
} from "../../ui";

/** The host decides whether it can pick a local Leader. The conversations subscription
 * opens the resulting chat only while this page is still selected, even on another device. */
export function GlobalLeaderHome(props: {
  layout: Layout;
  onBack?: () => void;
  onExpandList?: () => void;
  attachExpandList?: (node: ViewRef | null) => void;
  onCreateAgent: (choose: (id: string) => void) => void;
}): JSX.Element {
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
  const passedOver = signal<AgentView | undefined>();
  const runtime = (): boolean => host.can("agents.resolveRuntime");
  const choose = signal(false);
  const ready = (): boolean =>
    host.state().status === "open" && !!host.state().targets.agents;
  async function ensure(agentId?: string): Promise<void> {
    if (busy()) {
      return;
    }
    busy.set(true);
    failure.set("");
    try {
      await host.call(
        "conversations",
        "ensureGlobalLeader",
        agentId !== undefined && agentId !== "" ? { agentId } : {},
      );
      passedOver.set(undefined);
    } catch (problem) {
      const refused = leaderRefusal(problem);
      if (refused?.code === "global_leader_required") {
        passedOver.set(
          refused.agentId === undefined
            ? undefined
            : host.agent(refused.agentId),
        );
      } else {
        failure.set(problemText(problem, host.names));
      }
      choose.set(true);
    } finally {
      busy.set(false);
    }
  }
  let attempted = false;
  effect(() => {
    if (runtime() || attempted || !ready() || host.people().length === 0) {
      return;
    }
    attempted = true;
    untracked(() => void ensure());
  });
  const phone = (): boolean => props.layout === "phone";
  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <Header
        title={leaderName(host)}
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
