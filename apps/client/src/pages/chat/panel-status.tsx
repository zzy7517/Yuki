import type { MemberView } from "@eta/client-contracts";
import { View } from "nsh";
import { colors, Label, row } from "../../components";
import { StatusDot } from "../../components/status-dot";
import { space } from "../../components/tokens";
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
}) {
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
