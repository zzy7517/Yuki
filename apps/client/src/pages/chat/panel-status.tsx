import {
  colors,
  Label,
  row,
  StatusDot,
  border,
  control,
  icon,
  opacity,
  space,
} from "../../ui";
import type { MemberView } from "@yuki/client-contracts";
import { View, type JSX } from "nsh";

import { LinearStatusIcon } from "../../components/status-dot";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { activeReply } from "./member-status";

/** Names in a row, as a sentence joins them: "Lin and Ada", "Lin, Ada and Grace", "Lin、Ada". */
export function joinNames(names: string[]): string {
  if (names.length < 2) {
    return names.join("");
  }
  const and = uiText("groupNameAnd");
  if (names.length === 2) {
    return names.join(and);
  }
  const comma = uiText("queueSeparator");
  return `${names.slice(0, -1).join(comma)}${and}${names.at(-1)!}`;
}

/**
 * The group's state in one line, atop the panel: what waits for the user, else who is working,
 * else that nobody is. The dot carries the state's colour and nothing else does
 * (docs/DESIGN.md §9).
 */
export function GroupStatus(props: {
  /** How many things in the group wait for the user (the panel's attention count). */
  waiting: number;
  members: MemberView[];
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const working = (): string[] =>
    props.members
      .filter((member) => activeReply(member.status))
      .map((member) => host.agent(member.agentId)?.name ?? uiText("agent"));
  const text = (): string =>
    props.waiting > 0
      ? uiText("waitingForYou", { value1: props.waiting })
      : working().length
        ? uiText("groupStatusWorking", { names: joinNames(working()) })
        : uiText("groupStatusQuiet");
  const color = (): string =>
    props.waiting > 0 ? c().warning : working().length ? c().blue : c().muted;
  return (
    <View
      testID="group-status"
      accessibilityLabel={text()}
      style={{
        ...row,
        height: space[32],
        gap: space[8],
        paddingHorizontal: space[12],
        flexShrink: 0,
      }}
    >
      <StatusDot
        color={color()}
        opacity={props.waiting > 0 || working().length ? 1 : 0.4}
      />
      <Label variant="small" tone="muted" lines={1} style={{ flex: 1 }}>
        {text()}
      </Label>
    </View>
  );
}

/**
 * Unified live summary strip for the global Leader right rail, sitting directly under the
 * Tasks / Files tabs. Aggregates genuinely executing tasks, tasks + chat items needing attention,
 * and active Leader turns so the header never contradicts the running list below.
 */
export function LeaderStatusStrip(props: {
  runningTasks: number;
  attentionTasks: number;
  waitingChat: number;
  members: MemberView[];
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const workingMembers = (): string[] =>
    props.members
      .filter((member) => activeReply(member.status))
      .map((member) => host.agent(member.agentId)?.name ?? uiText("agent"));
  const totalAttention = (): number => props.attentionTasks + props.waitingChat;
  const hasRunning = (): boolean => props.runningTasks > 0;
  const hasMemberWorking = (): boolean =>
    !hasRunning() && workingMembers().length > 0;
  const hasAttention = (): boolean => totalAttention() > 0;
  const hasAnySignal = (): boolean =>
    hasRunning() || hasMemberWorking() || hasAttention();

  const runningText = (): string =>
    hasRunning()
      ? uiText("leaderStatusRunning", { count: props.runningTasks })
      : hasMemberWorking()
        ? uiText("groupStatusWorking", { names: joinNames(workingMembers()) })
        : "";
  const attentionText = (): string =>
    hasAttention()
      ? uiText("leaderStatusAttention", { count: totalAttention() })
      : "";
  const quietText = (): string => uiText("groupStatusQuiet");
  const scopeText = (): string => uiText("leaderScopeThisChat");

  const summaryLabel = (): string =>
    [hasAnySignal() ? runningText() : quietText(), attentionText(), scopeText()]
      .filter(Boolean)
      .join(" · ");

  return (
    <View
      testID="group-status"
      accessibilityLabel={summaryLabel()}
      style={{
        ...row,
        justifyContent: "space-between",
        height: control.md,
        gap: space[8],
        paddingHorizontal: space[12],
        borderBottomWidth: border.hair,
        borderColor: c().border,
        flexShrink: 0,
      }}
    >
      <View style={{ ...row, gap: space[12], flex: 1, minWidth: 0 }}>
        <If when={hasRunning() || hasMemberWorking()}>
          <View
            testID="leader-status-running"
            style={{ ...row, gap: space[4], flexShrink: 1, minWidth: 0 }}
          >
            <LinearStatusIcon kind="running" color={c().blue} size={icon.sm} />
            <Label
              variant="caption"
              tone="muted"
              lines={1}
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {runningText()}
            </Label>
          </View>
        </If>
        <If when={hasAttention()}>
          <View
            testID="leader-status-attention"
            style={{ ...row, gap: space[4], flexShrink: 0 }}
          >
            <LinearStatusIcon
              kind="review"
              color={c().warning}
              size={icon.sm}
            />
            <Label
              variant="caption"
              tone="muted"
              lines={1}
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {attentionText()}
            </Label>
          </View>
        </If>
        <If when={!hasAnySignal()}>
          <View
            testID="leader-status-quiet"
            style={{ ...row, gap: space[4], flexShrink: 1, minWidth: 0 }}
          >
            <StatusDot color={c().faint} opacity={opacity.disabled} />
            <Label
              variant="caption"
              tone="faint"
              lines={1}
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {quietText()}
            </Label>
          </View>
        </If>
      </View>
      <Label variant="caption" tone="faint" lines={1} style={{ flexShrink: 0 }}>
        {scopeText()}
      </Label>
    </View>
  );
}
