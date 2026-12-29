import type {
  SwarmMemberView,
  SwarmSummaryMemberView,
} from "@yuki/client-contracts";
import { type JSX, View } from "nsh";
import { SwarmMemberDot } from "../../../components/swarm-dot";
import { uiText } from "../../../i18n";
import {
  type ConversationSwarmController,
  formatRuntimeModel,
} from "../../../services/swarms";
import {
  Badge,
  border,
  Button,
  colors,
  control,
  hint,
  Icon,
  icon,
  Label,
  row,
  space,
  weight,
} from "../../../ui";

export interface SwarmWorkerBarProps {
  conversationId: string;
  memberName: string;
  fallbackDirectory?: string | undefined;
  phone: boolean;
  swarm: ConversationSwarmController;
  onBackToCoordinator: () => void;
}

/**
 * Context bar shown above a Task Swarm worker conversation tab: back-to-coordinator action,
 * live status dot, member name, runtime/model, git branch, workdir (falling back to the task
 * workspace for `inherit` workers), and killed badge.
 */
export function SwarmWorkerBar(props: SwarmWorkerBarProps): JSX.Element {
  const c = colors();
  const liveWorker = (): SwarmMemberView | undefined =>
    props.swarm
      .snapshot()
      ?.members.find(
        (member) => member.conversationId === props.conversationId,
      );
  const summaryWorker = (): SwarmSummaryMemberView | undefined =>
    props.swarm
      .summary()
      ?.members.find(
        (member) => member.conversationId === props.conversationId,
      );

  const memberName = (): string =>
    liveWorker()?.name ?? summaryWorker()?.name ?? props.memberName;
  const memberState = (): SwarmMemberView["state"] =>
    liveWorker()?.state ?? summaryWorker()?.state ?? "waiting";
  const memberDone = (): boolean =>
    liveWorker()?.done ?? summaryWorker()?.done ?? false;
  const runtimeText = (): string =>
    formatRuntimeModel(
      liveWorker()?.runtime ?? summaryWorker()?.runtime ?? "",
      liveWorker()?.model ?? summaryWorker()?.model,
    );
  const branch = (): string => (liveWorker()?.branch ?? "").trim();
  const workdir = (): string =>
    (liveWorker()?.workdir ?? props.fallbackDirectory ?? "").trim();

  return (
    <View
      testID="swarm-worker-bar"
      style={{
        ...row,
        alignItems: "center",
        gap: space[8],
        paddingHorizontal: space[12],
        paddingVertical: space[4],
        borderBottomWidth: border.hair,
        borderColor: c().border,
        backgroundColor: c().surface,
        flexShrink: 0,
      }}
    >
      <Button
        testID="swarm-worker-back"
        icon="back"
        iconSize={icon.sm}
        tone="ghost"
        labelTone="mutedInk"
        hoverTone="ink"
        size={props.phone ? control.touch : control.sm}
        labelVariant="caption"
        label={uiText("swarmBackToCoordinator")}
        onPress={() => {
          props.onBackToCoordinator();
        }}
      />
      <SwarmMemberDot state={memberState()} done={memberDone()} />
      <Label
        variant="small"
        weight={weight.strong}
        lines={1}
        style={{ flexShrink: 0 }}
      >
        {memberName()}
      </Label>
      <If when={runtimeText() !== ""}>
        <Label
          variant="caption"
          mono
          tone="muted"
          lines={1}
          style={{ flexShrink: 1, minWidth: 0 }}
        >
          {runtimeText()}
        </Label>
      </If>
      <If when={branch() !== ""}>
        <View
          testID="swarm-worker-branch"
          accessibilityLabel={uiText("swarmWorkerBranch", {
            branch: branch(),
          })}
          tooltip={hint(uiText("swarmWorkerBranch", { branch: branch() }), c)}
          style={{ ...row, gap: space[4], flexShrink: 1, minWidth: 0 }}
        >
          <Icon name="gitBranch" size={icon.sm} tone="muted" />
          <Label variant="caption" mono tone="muted" lines={1}>
            {branch()}
          </Label>
        </View>
      </If>
      <If when={!props.phone && workdir() !== ""}>
        <View
          testID="swarm-worker-workdir"
          tooltip={hint(workdir(), c)}
          style={{ flex: 1, minWidth: 0 }}
        >
          <Label variant="caption" mono tone="muted" lines={1}>
            {workdir()}
          </Label>
        </View>
      </If>
      <If when={props.phone || workdir() === ""}>
        <View style={{ flex: 1, minWidth: 0 }} />
      </If>
      <If when={memberState() === "killed"}>
        <Badge
          testID="swarm-worker-killed"
          size="caption"
          tone="neutral"
          label={uiText("swarmStateKilled")}
        />
      </If>
    </View>
  );
}
