import {
  cleanup,
  createMotion,
  effect,
  type JSX,
  lifecycle,
  reduceMotion,
  View,
} from "nsh";
import { loops } from "../../../assets/bloub/avatars.gen";
import { bloubOf } from "./catalog";

export type AvatarActivity = keyof typeof loops;

// No animation objects for ordinary pictures, history or reduced motion.
export function AvatarMotion(props: {
  seed?: string;
  activity?: AvatarActivity;
  size: number;
  children: JSX.Element;
}): JSX.Element {
  const active = (): AvatarActivity | undefined => {
    if (
      !props.activity ||
      reduceMotion() ||
      lifecycle() === "background" ||
      !bloubOf(props.seed)
    ) {
      return undefined;
    }
    return props.activity;
  };
  return (
    <If when={active()} else={props.children}>
      {(state) => (
        <Loop activity={state()} size={props.size}>
          {props.children}
        </Loop>
      )}
    </If>
  );
}

function Loop(props: {
  activity: AvatarActivity;
  size: number;
  children: JSX.Element;
}): JSX.Element {
  const playback = createMotion();
  effect(() => {
    const loop = loops[props.activity];
    const size = props.size;
    void playback.play({
      keyframes: loop.frames.map(({ x, y, rotate, scaleX, scaleY }) => ({
        translateX: x * size,
        translateY: y * size,
        rotate,
        scaleX,
        scaleY,
      })),
      duration: loop.duration,
      easing: "linear",
      iterations: "infinite",
    });
    cleanup(() => {
      playback.stop();
    });
  });
  return (
    <View
      testID={`bloub-${props.activity}`}
      style={{
        width: props.size,
        height: props.size,
        flexShrink: 0,
        ...playback.style,
      }}
    >
      {props.children}
    </View>
  );
}
