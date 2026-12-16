import { Image, View } from "nsh";
import { Host } from "../services/host";
import { logoSource } from "./model-logos";
import { runtimeLogo } from "./runtime-logos";
import {
  avatarFill,
  avatarInk,
  avatarInitial,
  avatarOf,
  patternSvg,
} from "./avatar-custom";
import { colors, densityDefaults } from "./theme";
import type { TextVariant } from "./theme";
import { radius } from "./tokens";
import { Label } from "./text";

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
  size?: number;
  testID?: string;
}) {
  const host = Host();
  const density = densityDefaults();
  const c = colors();
  const size = () => props.size ?? density().avatar;
  const seed = () => {
    if (props.seed !== undefined && props.seed !== "") return props.seed;
    return host?.agent(props.id)?.avatarSeed ?? "";
  };
  const name = () => host?.agent(props.id)?.name ?? props.id ?? "";
  const avatar = () => avatarOf(seed());
  const box = () => ({
    width: size(),
    height: size(),
    borderRadius: radius.pill,
    flexShrink: 0,
  });
  const fill = () => avatarFill(name());
  const text = () => {
    const one = avatar();
    if (one.kind === "char") return one.text;
    return one.kind === "image" || one.kind === "pattern"
      ? ""
      : avatarInitial(name());
  };
  const pattern = () => {
    const one = avatar();
    return one.kind === "pattern" ? one.number : 1;
  };
  const pictureSrc = () => {
    const one = avatar();
    return one.kind === "image" ? one.src : "";
  };
  const runtimeSrc = () => {
    if (avatar().kind !== "runtime" && avatar().kind !== "default") return "";
    const runtime = host?.agent(props.id)?.runtime ?? "";
    const mark = runtime === "" ? undefined : runtimeLogo(runtime, runtime);
    if (mark === undefined) return "";
    return logoSource(mark, c().ink);
  };
  const picture = (src: string) => (
    <Image src={src} fadeDuration={0} style={box()} />
  );
  // Match Orca's 14px glyph in a 16px chat avatar. Square marks keep their corners.
  const markSide = () => Math.max(1, Math.round(size() * 0.875));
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
      <View style={{ ...box(), overflow: "hidden" }}>
        {picture(pictureSrc())}
      </View>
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

/**
 * The user's own face ("Me"): two eyes on a neutral disc. The routine report's feedback thread draws it.
 * @public
 */
export function UserFace(props: { size?: number }) {
  const c = colors();
  const size = () => props.size ?? 20;
  const eye = (left: number) => ({
    position: "absolute" as const,
    left: size() * left,
    top: size() * 0.4,
    width: Math.max(1, Math.round(size() * 0.12)),
    height: Math.max(1, Math.round(size() * 0.2)),
    backgroundColor: c().ink,
  });
  return (
    <View
      accessibilityElementsHidden
      style={{
        width: size(),
        height: size(),
        borderRadius: size() / 2,
        backgroundColor: c().strong,
        flexShrink: 0,
      }}
    >
      <View style={eye(0.3)} />
      <View style={eye(0.58)} />
    </View>
  );
}
