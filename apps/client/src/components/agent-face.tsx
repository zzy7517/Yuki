import { computed, Image, View } from "nsh";
import { Host } from "../services/host";
import { tintedLogo } from "../pages/settings/models/logos";
import { runtimeLogo } from "../pages/settings/runtimes/logos";
import {
  avatarFill,
  avatarInk,
  avatarInitial,
  avatarOf,
  patternSvg,
  runtimeSeed,
} from "./avatar-custom";
import { pixelbotUri } from "./pixelbot";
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
 * The agent's avatar, drawn from its `avatarSeed` (`./avatar-custom`): a Pixelbot
 * drawn from the seed, or from its id when it never drew one, so a rename keeps it; a character;
 * a built-in pattern; or a picture of the user's own. The web and the phone app draw the same
 * seed. `seed` draws that avatar instead: the editor's, while a draw passes over faces or a new
 * one is being saved.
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
    const agent = host?.agent(props.id);
    if (agent?.avatarSeed) return agent.avatarSeed;
    const runtime = agent?.runtime ?? "";
    if (runtime !== "" && runtimeLogo(runtime, runtime) !== undefined)
      return runtimeSeed;
    return props.id ?? "agent";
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
    return one.kind === "initial" ? avatarInitial(name()) : "";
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
    if (avatar().kind !== "runtime") return "";
    const runtime = host?.agent(props.id)?.runtime ?? "";
    const mark = runtime === "" ? undefined : runtimeLogo(runtime, runtime);
    if (mark === undefined) return "";
    return mark.startsWith("data:") ? mark : tintedLogo(mark, c().ink);
  };
  // Pixelbot already fills its square. The circle is the avatar's own mask.
  const src = computed(() => pixelbotUri(seed()));
  const picture = (src: string) => (
    <Image src={src} fadeDuration={0} style={box()} />
  );
  const markSide = () => Math.max(1, Math.round(size() * 0.62));
  const drawn = (
    <If
      when={avatar().kind === "image"}
      else={
        <If
          when={avatar().kind === "pattern"}
          else={
            <If
              when={avatar().kind === "char" || avatar().kind === "initial"}
              else={picture(src())}
            >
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
            </If>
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
        accessibilityElementsHidden
        style={{
          ...box(),
          backgroundColor: c().surface,
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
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
 * The user's own face ("Me"): the design's grey disc with two dark eyes, the
 * same in both themes. The routine report's feedback thread draws it.
 * @public
 */
export function UserFace(props: { size?: number }) {
  const size = () => props.size ?? 20;
  const eye = (left: number) => ({
    position: "absolute" as const,
    left: size() * left,
    top: size() * 0.4,
    width: Math.max(1, Math.round(size() * 0.12)),
    height: Math.max(1, Math.round(size() * 0.2)),
    // design-value: the drawn face's own ink, the same in both themes
    backgroundColor: "#2b2b2b",
  });
  return (
    <View
      accessibilityElementsHidden
      style={{
        width: size(),
        height: size(),
        borderRadius: size() / 2,
        // design-value: the drawn face's own skin, the same in both themes
        backgroundColor: "#b8b8b8",
        flexShrink: 0,
      }}
    >
      <View style={eye(0.3)} />
      <View style={eye(0.58)} />
    </View>
  );
}
