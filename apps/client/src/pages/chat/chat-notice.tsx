import { Banner } from "../../ui";
import type { JSX } from "nsh";

/**
 * One line of warning above a chat: what stops it or is wrong with it, and the control that
 * supplies the way out (`role="alert"`, so it is said at once).
 */
export function Notice(props: {
  phone: boolean;
  testID: string;
  children?: JSX.Element;
}): JSX.Element {
  return (
    <Banner tone="warning" phone={props.phone} testID={props.testID}>
      {props.children}
    </Banner>
  );
}
