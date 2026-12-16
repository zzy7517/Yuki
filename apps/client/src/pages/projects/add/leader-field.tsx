import type { ViewStyle } from "nsh";
import { View } from "nsh";
import { Label, row } from "../../../components";
import { LeaderSelect } from "../../../components/leader-select";
import { control, space } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import type { useProjectLeader } from "../../../services/leader";

/** The word "Leader" at the row's left, as wide as a form's other names. */
const labelWidth = 72;
/** The row's height at each layout, for a dialog's own measure. */
export const leaderFieldHeight = { phone: 116, desktop: 104 } as const;

/**
 * A new project's Leader, chosen as the project is made: the field every way of adding a
 * project carries (browse, clone, create, several at once, an empty one). It opens on the last
 * Leader chosen on this device, or the first agent on the project's machine; where the machine
 * has none, the picker says so and offers the agent creator.
 */
export function LeaderField(props: {
  leader: ReturnType<typeof useProjectLeader>;
  machineId: string | undefined;
  phone: boolean;
  disabled?: boolean;
  onCreateAgent?: () => void;
  style?: ViewStyle;
}) {
  return (
    <View testID="leader-field" style={{ gap: space[4], ...props.style }}>
      <View style={{ ...row, alignItems: "center", gap: space[12] }}>
        <Label
          variant="small"
          tone="muted"
          lines={1}
          style={{ width: labelWidth, flexShrink: 0 }}
        >
          {uiText("leader")}
        </Label>
        <View style={{ flex: 1, minWidth: 0 }}>
          <LeaderSelect
            value={props.leader.chosen()}
            machineId={props.machineId}
            disabled={props.disabled}
            candidates={props.leader.candidates}
            triggerStyle={{
              height: props.phone ? control.touch : control.lg,
              width: "100%",
            }}
            onChange={props.leader.pick}
            onCreateAgent={props.onCreateAgent}
          />
        </View>
      </View>
      <Label variant="caption" tone="muted">
        {uiText("leaderPickHint")}
      </Label>
    </View>
  );
}
