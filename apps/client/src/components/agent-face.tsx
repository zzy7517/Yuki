import { AvatarMotion, type AvatarActivity } from "./bloub";
import {
  AvatarImage,
  colors,
  densityDefaults,
  type TextVariant,
  radius,
  Label,
} from "../ui";
import { Image, View, type JSX, type ImageAsset } from "nsh";
import { Host } from "../services/host";
import { logoSource } from "./model-logos";
import { runtimeLogo } from "./runtime-logos";
import {
  avatarFill,
  avatarInk,
  avatarInitial,
  avatarOf,
  patternSvg,
  type Avatar,
} from "./avatar-custom";

/** The type scale's step a character takes in an avatar of `size`: each step reads in its own
 * range of sizes, so the glyph is never a size the scale does not have. */
function glyphVariant(size: number): TextVariant {
  return size <= 16
    ? "caption"
    : size <= 24
      ? "small"
      : size <= 32
        ? "body"
        : "subtitle";
}

/**
 * The agent's avatar, drawn from its `avatarSeed` (`./avatar-custom`): a character; a built-in
 * pattern; a picture of the user's own; the mark of its runtime; or, when it chose none — empty,
 * or a seed from when faces were drawn at random — the runtime's mark again, or its initial when
 * the runtime has none. The web and the phone app draw the same seed. `seed` draws that avatar
 * instead: the editor's, while a new one is being saved.
 */
export function AgentFace(props: {
  id?: string | null;
  seed?: string;
  activity?: AvatarActivity;
  size?: number;
  testID?: string;
}): JSX.Element {
  const host = Host();
  const density = densityDefaults();
  const c = colors();
  const size = (): number => props.size ?? density().avatar;
  const seed = (): string => {
    if (props.seed !== undefined && props.seed !== "") {
      return props.seed;
    }
    return host?.agentDisplay(props.id)?.avatarSeed ?? "";
  };
  const name = (): string =>
    host?.agentDisplay(props.id)?.name ?? props.id ?? "";
  const avatar = (): Avatar => avatarOf(seed());
  const box = (): {
    width: number;
    height: number;
    borderRadius: 999;
    flexShrink: number;
  } => ({
    width: size(),
    height: size(),
    borderRadius: radius.pill,
    flexShrink: 0,
  });
  const fill = (): string => avatarFill(name());
  const text = (): string => {
    const one = avatar();
    if (one.kind === "char") {
      return one.text;
    }
    return one.kind === "image" || one.kind === "pattern"
      ? ""
      : avatarInitial(name());
  };
  const pattern = (): number => {
    const one = avatar();
    return one.kind === "pattern" ? one.number : 1;
  };
  const pictureSrc = (): string => {
    const one = avatar();
    return one.kind === "image" ? one.src : "";
  };
  const runtimeSrc = (): string | ImageAsset => {
    if (avatar().kind !== "runtime" && avatar().kind !== "default") {
      return "";
    }
    const runtime = host?.agentDisplay(props.id)?.runtime ?? "";
    const mark = runtime === "" ? undefined : runtimeLogo(runtime);
    if (mark === undefined) {
      return "";
    }
    return logoSource(mark, c().ink);
  };
  const picture = (src: string): JSX.Element => (
    <AvatarImage
      src={src}
      style={box()}
      imageStyle={box()}
      accessibilityElementsHidden
    />
  );
  // Match Orca's 14px glyph in a 16px chat avatar. Square marks keep their corners.
  const markSide = (): number => Math.max(1, Math.round(size() * 0.875));
  const drawn = (
    <If
      when={avatar().kind === "image"}
      else={
        <If
          when={avatar().kind === "pattern"}
          else={
            <View
              testID={props.testID}
              accessibilityElementsHidden
              style={{
                ...box(),
                backgroundColor: fill(),
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Label
                variant={glyphVariant(size())}
                weight={700}
                lines={1}
                style={{ color: avatarInk(fill()) }}
              >
                {text()}
              </Label>
            </View>
          }
        >
          {picture(
            `data:image/svg+xml;utf8,${encodeURIComponent(
              patternSvg(pattern(), fill(), avatarInk(fill())),
            )}`,
          )}
        </If>
      }
    >
      <AvatarMotion seed={seed()} activity={props.activity} size={size()}>
        <View style={{ ...box(), overflow: "hidden" }}>
          {picture(pictureSrc())}
        </View>
      </AvatarMotion>
    </If>
  );
  return (
    <If when={runtimeSrc() !== ""} else={drawn}>
      <View
        testID={props.testID}
        accessibilityElementsHidden
        style={{
          ...box(),
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Image
          src={runtimeSrc()}
          fadeDuration={0}
          style={{ width: markSide(), height: markSide() }}
        />
      </View>
    </If>
  );
}
