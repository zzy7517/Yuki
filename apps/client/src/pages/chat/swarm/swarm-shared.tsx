import type { SwarmMemberRole, SwarmMemberState } from "@yuki/client-contracts";
import { type JSX, type TextStyle, View } from "nsh";
import { SwarmAvatar, SwarmMemberDot } from "../../../components/swarm-dot";
import { uiText } from "../../../i18n";
import { colors, radius, space } from "../../../ui";

export {
  SwarmAvatar,
  swarmStateLabel,
  swarmStateTone,
} from "../../../components/swarm-dot";

/** Shared tabular-digits style for counts, timestamps, and progress fractions. */
export const tabularStyle: TextStyle = { fontVariant: ["tabular-nums"] };

/** Localized display name for a swarm board post author (`you`, `monitor`, or member name). */
export function swarmAuthorLabel(agent: string): string {
  if (agent === "you") {
    return uiText("swarmAuthorYou");
  }
  if (agent === "monitor") {
    return uiText("swarmAuthorMonitor");
  }
  return agent;
}

export interface SwarmAvatarWithDotProps {
  name: string;
  role?: SwarmMemberRole | "you" | "monitor";
  size?: number;
  state?: SwarmMemberState;
  done?: boolean;
  phaseIndex?: number;
  showDot?: boolean;
}

/** Monogram avatar disc with an optional live status dot anchored at the bottom-right corner. */
export function SwarmAvatarWithDot(
  props: SwarmAvatarWithDotProps,
): JSX.Element {
  const c = colors();
  const dotState = (): SwarmMemberState | undefined =>
    props.showDot === false ? undefined : props.state;

  return (
    <View style={{ position: "relative", flexShrink: 0 }}>
      <SwarmAvatar name={props.name} role={props.role} size={props.size} />
      <If when={dotState()}>
        {(state) => (
          <View
            style={{
              position: "absolute",
              right: -space[2],
              bottom: -space[2],
              borderRadius: radius.pill,
              backgroundColor: c().canvas,
            }}
          >
            <SwarmMemberDot
              state={state()}
              done={props.done}
              phaseIndex={props.phaseIndex}
            />
          </View>
        )}
      </If>
    </View>
  );
}
