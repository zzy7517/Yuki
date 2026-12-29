import type { SwarmMemberRole, SwarmMemberState } from "@yuki/client-contracts";
import {
  cleanup,
  createMotion,
  effect,
  reduceMotion,
  View,
  type JSX,
  type MotionSpec,
} from "nsh";
import { uiText } from "../i18n";
import {
  border,
  colors,
  dotSize,
  Icon,
  icon,
  Label,
  opacity,
  radius,
  StatusDot,
  weight,
} from "../ui";

/** Avatar diameter for swarm member rows and board posts (on the 4px grid). */
export const swarmAvatarSize = 28;
const breathDurationMs = 1600;
const breathPhaseStepMs = 240;

const breathSpec: MotionSpec = {
  keyframes: {
    opacity: [0.45, 0.08, 0.45],
    scaleX: [1, 1.75, 1],
    scaleY: [1, 1.75, 1],
  },
  duration: breathDurationMs,
  easing: "easeInOut",
  iterations: "infinite",
};

const stateLabelKey: Record<
  SwarmMemberState,
  | "swarmStateWorking"
  | "swarmStateWaiting"
  | "swarmStateBlocked"
  | "swarmStateStarting"
  | "swarmStateStopped"
  | "swarmStateKilled"
> = {
  working: "swarmStateWorking",
  waiting: "swarmStateWaiting",
  blocked: "swarmStateBlocked",
  starting: "swarmStateStarting",
  stopped: "swarmStateStopped",
  killed: "swarmStateKilled",
};

const stateToneMap: Record<SwarmMemberState, "blue" | "warningInk" | "muted"> =
  {
    working: "blue",
    starting: "blue",
    blocked: "warningInk",
    waiting: "muted",
    stopped: "muted",
    killed: "muted",
  };

const stateOpacityMap: Record<SwarmMemberState, number> = {
  starting: opacity.muted,
  stopped: opacity.muted,
  killed: opacity.disabled,
  working: 1,
  waiting: 1,
  blocked: 1,
};

const roleTextToneMap: Record<
  SwarmMemberRole | "you" | "monitor",
  "canvas" | "warningInk" | "ink"
> = {
  coordinator: "canvas",
  you: "warningInk",
  monitor: "ink",
  worker: "ink",
};

/** Localized status label for a swarm member (completion takes display precedence). */
export function swarmStateLabel(
  state: SwarmMemberState,
  done?: boolean,
): string {
  if (done === true && state !== "killed") {
    return uiText("swarmStateDone");
  }
  return uiText(stateLabelKey[state]);
}

/** Semantic text tone matching `docs/DESIGN.md` §3 and §9 for a swarm member state. */
export function swarmStateTone(
  state: SwarmMemberState,
  done?: boolean,
): "green" | "blue" | "warningInk" | "muted" {
  if (done === true && state !== "killed") {
    return "green";
  }
  return stateToneMap[state];
}

function swarmInitial(name: string): string {
  const trimmed = name.trim();
  const code = trimmed.codePointAt(0);
  return code === undefined ? "?" : String.fromCodePoint(code).toUpperCase();
}

export interface SwarmMemberDotProps {
  state: SwarmMemberState;
  done?: boolean;
  size?: number;
  phaseIndex?: number;
  testID?: string;
}

/**
 * Swarm member status indicator shared across the chat list, above-input strip, and Swarm panel.
 * Working members emit a native `createMotion()` breathing halo that stops under `reduceMotion()`.
 */
export function SwarmMemberDot(props: SwarmMemberDotProps): JSX.Element {
  const c = colors();
  const breath = createMotion();
  let delayTimer: ReturnType<typeof setTimeout> | undefined = undefined;

  function stopBreath(): void {
    if (delayTimer !== undefined) {
      clearTimeout(delayTimer);
      delayTimer = undefined;
    }
    breath.stop();
    breath.reset();
  }

  effect(() => {
    const working =
      props.done !== true && props.state === "working" && !reduceMotion();
    if (!working) {
      stopBreath();
      return;
    }
    const phase = (props.phaseIndex ?? 0) % 6;
    const start = (): void => {
      void breath.play(breathSpec);
    };
    if (phase === 0) {
      start();
    } else {
      delayTimer = setTimeout(() => {
        delayTimer = undefined;
        start();
      }, phase * breathPhaseStepMs);
    }
    cleanup(stopBreath);
  });

  const size = (): number => props.size ?? dotSize;
  const boxSize = (): number => Math.max(size(), icon.sm);
  const completed = (): boolean =>
    props.done === true && props.state !== "killed";
  const working = (): boolean => !completed() && props.state === "working";

  const dotColor = (): string => {
    if (props.state === "starting") {
      return c().blue;
    }
    if (props.state === "blocked") {
      return c().warning;
    }
    return c().faint;
  };

  const dotOpacity = (): number => stateOpacityMap[props.state];

  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      style={{
        width: boxSize(),
        height: boxSize(),
        flexShrink: 0,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <If
        when={completed()}
        else={
          <If
            when={working()}
            else={
              <StatusDot
                color={dotColor()}
                size={size()}
                running={props.state === "starting"}
                opacity={dotOpacity()}
              />
            }
          >
            <If
              when={!reduceMotion()}
              else={
                <StatusDot
                  testID={
                    props.testID !== undefined
                      ? `${props.testID}-static`
                      : undefined
                  }
                  color={c().blue}
                  size={size()}
                  running
                />
              }
            >
              <>
                <View
                  testID={
                    props.testID !== undefined
                      ? `${props.testID}-halo`
                      : undefined
                  }
                  style={{
                    position: "absolute",
                    width: size(),
                    height: size(),
                    borderRadius: radius.pill,
                    backgroundColor: c().blue,
                    ...breath.style,
                  }}
                />
                <View
                  testID={
                    props.testID !== undefined
                      ? `${props.testID}-core`
                      : undefined
                  }
                  style={{
                    width: size(),
                    height: size(),
                    borderRadius: radius.pill,
                    backgroundColor: c().blue,
                  }}
                />
              </>
            </If>
          </If>
        }
      >
        <Icon name="check" size={icon.sm} tone="green" />
      </If>
    </View>
  );
}

export interface SwarmAvatarProps {
  name: string;
  role?: SwarmMemberRole | "you" | "monitor";
  size?: number;
  testID?: string;
}

/** Monochrome-first monogram disc for swarm members, `you`, and `monitor`. */
export function SwarmAvatar(props: SwarmAvatarProps): JSX.Element {
  const c = colors();
  const size = (): number => props.size ?? swarmAvatarSize;
  const resolvedRole = (): SwarmMemberRole | "you" | "monitor" => {
    if (props.role !== undefined) {
      return props.role;
    }
    if (props.name === "coordinator") {
      return "coordinator";
    }
    if (props.name === "you") {
      return "you";
    }
    if (props.name === "monitor") {
      return "monitor";
    }
    return "worker";
  };

  const backgroundColor = (): string => {
    const role = resolvedRole();
    if (role === "coordinator") {
      return c().ink;
    }
    if (role === "you" || role === "monitor") {
      return c().surface;
    }
    return c().selected;
  };

  const borderColor = (): string => {
    const role = resolvedRole();
    if (role === "coordinator") {
      return c().ink;
    }
    if (role === "you") {
      return c().warning;
    }
    return c().border;
  };

  const textTone = (): "canvas" | "warningInk" | "ink" =>
    roleTextToneMap[resolvedRole()];

  const initial = (): string =>
    resolvedRole() === "you"
      ? swarmInitial(uiText("swarmAuthorYou"))
      : swarmInitial(props.name);

  return (
    <View
      testID={props.testID}
      accessibilityElementsHidden
      style={{
        width: size(),
        height: size(),
        borderRadius: radius.pill,
        borderWidth: resolvedRole() === "you" ? border.thick : border.hair,
        borderColor: borderColor(),
        backgroundColor: backgroundColor(),
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <If
        when={resolvedRole() === "monitor"}
        else={
          <Label variant="caption" weight={weight.strong} tone={textTone()}>
            {initial()}
          </Label>
        }
      >
        <Icon name="clock" size={icon.sm} tone="muted" />
      </If>
    </View>
  );
}
