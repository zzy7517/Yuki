import { View } from "nsh";
import { colors, Label, row } from "../../../components";
import { Spinner } from "../../../components/spinner";
import { StatusDot } from "../../../components/status-dot";
import { icon, space } from "../../../components/tokens";

/** A release row (its name, notes and action), and its status column off phones. */
export const releaseRow = 72;
export const statusWidth = 148;

/** A release row's status: a dot in its tone, or a spinner while it is checking. */
export function ReleaseStatus(props: {
  tone: "blue" | "green" | "red" | "warning" | "strong";
  label: string;
  checking: boolean;
}) {
  const c = colors();
  return (
    <View style={{ ...row, gap: space[4] }}>
      <If when={props.checking} else={<StatusDot color={c()[props.tone]} />}>
        <Spinner size={icon.sm} tone="muted" />
      </If>
      <Label variant="small" tone={props.tone === "red" ? "red" : "mutedInk"}>
        {props.label}
      </Label>
    </View>
  );
}
