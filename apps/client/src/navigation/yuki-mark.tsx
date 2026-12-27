import { radius } from "../ui";
import { Image, type JSX } from "nsh";

import logo from "../../assets/Yuki-Logo.png";

/** The same picture as the application icon (`assets/Yuki-Logo.png`), clipped to a circle. */
export function YukiMark(props: {
  size: number;
  testID?: string;
}): JSX.Element {
  return (
    <Image
      testID={props.testID}
      src={logo}
      fadeDuration={0}
      accessibilityElementsHidden
      style={{
        width: props.size,
        height: props.size,
        flexShrink: 0,
        borderRadius: radius.pill,
      }}
    />
  );
}
