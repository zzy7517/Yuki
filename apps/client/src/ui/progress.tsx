import {
  Progress as ProgressBar,
  ProgressLabel,
  ProgressValue,
} from "shadcn-nsh/progress";
import type { JSX } from "nsh";

/** shadcn-nsh draws the phase, optional readout and track, including the reduced-motion state. */
export function Progress(props: {
  label: string;
  value?: number;
  showPercent?: boolean;
}): JSX.Element {
  return (
    <ProgressBar
      accessibilityLabel={props.label}
      indeterminate={props.value === undefined}
      value={props.value}
    >
      <ProgressLabel>{props.label}</ProgressLabel>
      <If when={props.showPercent === true && props.value !== undefined}>
        <ProgressValue />
      </If>
    </ProgressBar>
  );
}
