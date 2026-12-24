import {
  cleanup,
  colorScheme,
  computed,
  createMotion,
  effect,
  Image,
  type ImageAsset,
  lifecycle,
  reduceMotion,
  signal,
  View,
} from "nsh";
import { Button, colors, grow, Label, row } from "../components";
import { motion } from "../components/motion";
import { border, control, radius, space, weight } from "../components/tokens";
import { uiText } from "../i18n";
import type { Stage } from "../pages/tasks/overview-model";
import express from "../../assets/train/express.webp";
import pines from "../../assets/train/pines.webp";
import verge from "../../assets/train/verge.webp";
import { createStoredSignal } from "../services/stored";
import { TrainMedia, hasTrainMedia } from "./train-media";
import {
  cabin,
  scenery,
  winter,
  lights,
  motes,
  nearSnow,
  farSnow,
  stopFor,
} from "./train-art";

const snow = createStoredSignal<boolean>({
  key: "yuki.train.snow",
  initial: false,
  parse: (value) => value === "true",
});

const stackedLimit = "64%";
const heightLimit = "60%";
const sharedHeight = 136;
const maxHeight = 344;
// Glass bounds in the original 2172 × 724 painting.
const windowFraction = 0.742;
const windowVerticalFraction = 0.694;
const aperture = {
  left: "12.9%",
  top: "7.4%",
  width: `${windowFraction * 100}%`,
  height: `${windowVerticalFraction * 100}%`,
} as const;
const windowRadius = 82 / 2172;
const pinesMs = 14_000;
const vergeMs = 5_000;
const dustMs = 24_000;

// One pane per span. Native transforms scroll two copies past the same
// aperture, with no timers, image decoding or JS scene updates per frame.
function PassingStrip(props: {
  image: ImageAsset | string;
  width: number;
  fall?: number;
  duration: number;
  moving: boolean;
}) {
  const travel = createMotion();
  effect(() => {
    const width = props.width;
    const fall = props.fall;
    if (!width || !props.moving) return;
    void travel.play({
      keyframes: fall
        ? { translateY: [-fall, 0] }
        : { translateX: [0, -width] },
      duration: props.duration,
      easing: "linear",
      iterations: "infinite",
    });
    cleanup(() => travel.stop());
  });
  const tile = () =>
    ({
      width: props.width,
      height: props.fall ?? "100%",
      objectFit: "fill",
      flexShrink: 0,
    }) as const;
  return (
    <View
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        flexDirection: props.fall ? "column" : "row",
        width: props.fall ? props.width : props.width * 2,
        height: props.fall ? props.fall * 2 : "100%",
        ...travel.style,
      }}
    >
      <Image
        accessibilityElementsHidden
        src={props.image}
        fadeDuration={0}
        style={tile()}
      />
      <Image
        accessibilityElementsHidden
        src={props.image}
        fadeDuration={0}
        style={tile()}
      />
    </View>
  );
}

// A passing express on the adjacent track, independent of deliveries.
// Each keyframe spans three seconds. The train waits outside the glass.
function PassingExpress(props: { width: number }) {
  const travel = createMotion();
  const length = () => props.width * 2;
  effect(() => {
    if (!props.width) return;
    const end = -props.width - length();
    void travel.play({
      keyframes: {
        translateX: [0, 0, ...Array.from({ length: 19 }, () => end)],
      },
      duration: 60_000,
      iterations: "infinite",
      easing: "linear",
    });
    cleanup(() => travel.stop());
  });
  return (
    <View
      testID="train-express"
      style={{
        position: "absolute",
        left: 0,
        bottom: -length() * 0.01,
        width: props.width,
        height: length() * (200 / 1900),
        overflow: "hidden",
      }}
    >
      <Image
        accessibilityElementsHidden
        src={express}
        fadeDuration={0}
        style={{
          position: "absolute",
          left: props.width,
          width: length(),
          height: "100%",
          objectFit: "fill",
          ...travel.style,
        }}
      />
    </View>
  );
}

export function Train(props: {
  counts: Record<Stage, number>;
  missingTime: boolean;
  scoped: boolean;
  hidden: boolean;
  shared: "stack" | "side" | undefined;
  onExpand: (() => void) | undefined;
}) {
  const c = colors();
  const size = signal({ width: 0, height: 0 });
  const night = () => colorScheme() === "dark";
  const stop = computed(() => stopFor(props.counts.today));
  const lamp = computed(() => props.counts.attention > 0);
  const paused = signal(false);
  const playerOpen = signal(false);
  const fall = () => size().height * windowVerticalFraction;
  const still = () =>
    paused() || props.hidden || reduceMotion() || lifecycle() === "background";
  const moving = () => !still() && lamp();
  const span = () => size().width * windowFraction;
  const today = () =>
    !props.counts.today && props.missingTime
      ? uiText("overviewNoTime")
      : uiText("trainToday", { count: props.counts.today });
  const status = () =>
    [
      lamp()
        ? props.counts.attention === 1
          ? uiText("trainOneAction")
          : uiText("trainAttention", { count: props.counts.attention })
        : uiText("overviewClear"),
      uiText("leaderStatusRunning", { count: props.counts.running }),
    ].join(" · ");
  return (
    <View
      testID="train"
      style={{
        flexShrink: 1,
        maxHeight: props.shared === "stack" ? stackedLimit : heightLimit,
        minHeight: control.touch,
        borderBottomWidth: border.hair,
        borderColor: c().border,
      }}
    >
      <View
        testID={stop()}
        onLayout={({ bounds }) => size.set(bounds.size)}
        style={{
          width: "100%",
          alignSelf: "center",
          aspectRatio: size().width < 600 ? 2.35 : 3,
          maxHeight: props.shared === "stack" ? sharedHeight : maxHeight,
          flexShrink: 1,
          overflow: "hidden",
          borderRadius: radius.md,
        }}
      >
        <Image
          accessibilityElementsHidden
          src={cabin}
          fadeDuration={0}
          style={{ ...size(), objectFit: "fill" }}
        />
        <View
          style={{
            position: "absolute",
            ...aperture,
            borderRadius: size().width * windowRadius,
            overflow: "hidden",
          }}
        >
          <Image
            accessibilityElementsHidden
            src={(snow.get() ? winter : scenery)[stop()]}
            fadeDuration={still() ? 0 : motion.swap}
            style={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
          <View
            testID={moving() ? "train-moving" : "train-still"}
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: "100%",
              height: "100%",
            }}
          >
            <If
              when={snow.get()}
              else={
                <If when={lamp()}>
                  <PassingStrip
                    image={pines}
                    width={span()}
                    duration={pinesMs}
                    moving={moving()}
                  />
                  <PassingStrip
                    image={verge}
                    width={span()}
                    duration={vergeMs}
                    moving={moving()}
                  />
                  <PassingStrip
                    image={motes}
                    width={span()}
                    duration={dustMs}
                    moving={moving()}
                  />
                </If>
              }
            >
              <View testID="train-snow" style={grow}>
                <PassingStrip
                  image={farSnow}
                  width={span()}
                  fall={fall()}
                  duration={12_000}
                  moving={moving()}
                />
                <If when={moving() && stop() === "trainStation"}>
                  <PassingExpress width={span()} />
                </If>
                <PassingStrip
                  image={nearSnow}
                  width={span()}
                  fall={fall()}
                  duration={6_000}
                  moving={moving()}
                />
              </View>
            </If>
          </View>
        </View>
        <View
          testID={lamp() ? "train-lit" : "train-quiet"}
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            ...size(),
            backgroundColor: night() ? c().scrim : undefined,
          }}
        >
          <If when={lamp()}>
            <Image
              accessibilityElementsHidden
              src={lights}
              fadeDuration={0}
              style={{ ...size(), objectFit: "fill" }}
            />
          </If>
        </View>
      </View>
      <View
        style={{
          ...row,
          gap: space[4],
          minHeight: control.touch,
          paddingVertical: space[4],
        }}
      >
        <View style={grow}>
          <Label variant="small" weight={weight.medium} lines={1}>
            {[props.scoped && uiText("trainScope"), uiText(stop()), today()]
              .filter(Boolean)
              .join(" · ")}
          </Label>
          <Label variant="caption" tone="muted" lines={1}>
            {status()}
          </Label>
        </View>
        <Button
          iconOnly
          icon="snow"
          tone="ghost"
          size={control.touch}
          selected={snow.get()}
          label={uiText("trainSnow")}
          tooltip={uiText("trainSnow")}
          onPress={() => snow.set(!snow.get())}
        />
        <If when={hasTrainMedia()}>
          <Button
            iconOnly
            icon="music"
            tone="ghost"
            size={control.touch}
            selected={playerOpen()}
            expanded={playerOpen()}
            label={uiText("trainPlayer")}
            tooltip={uiText("trainPlayer")}
            onPress={() => playerOpen.set(!playerOpen())}
          />
        </If>
        <If when={lamp() && !reduceMotion()}>
          <Button
            iconOnly
            icon={paused() ? "play" : "pause"}
            tone="ghost"
            size={control.touch}
            label={uiText(paused() ? "officeResume" : "officePause")}
            onPress={() => paused.set(!paused())}
          />
        </If>
        <If when={props.shared}>
          <Button
            iconOnly
            icon="external"
            tone="ghost"
            size={control.touch}
            label={uiText("officeExpand")}
            onPress={() => props.onExpand?.()}
          />
        </If>
      </View>
      <If when={playerOpen()}>
        <TrainMedia />
      </If>
    </View>
  );
}
