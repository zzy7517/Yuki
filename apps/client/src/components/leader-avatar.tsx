import { AvatarMotion, type AvatarActivity } from "./bloub";
import { radius } from "../ui";
import { Image, type ImageAsset, type JSX } from "nsh";

import { avatarOf } from "./avatar-custom";
import logo from "../../assets/Yuki-Logo.png";

/** The Leader uses the application icon until a picture is chosen. */
export function LeaderAvatar(props: {
  seed?: string;
  activity?: AvatarActivity;
  size: number;
  testID?: string;
}): JSX.Element {
  const source = (): string | ImageAsset => {
    const avatar = avatarOf(props.seed);
    return avatar.kind === "image" ? avatar.src : logo;
  };
  return (
    <AvatarMotion seed={props.seed} activity={props.activity} size={props.size}>
      <Image
        testID={props.testID}
        src={source()}
        fadeDuration={0}
        accessibilityElementsHidden
        style={{
          width: props.size,
          height: props.size,
          flexShrink: 0,
          borderRadius: radius.pill,
        }}
      />
    </AvatarMotion>
  );
}
