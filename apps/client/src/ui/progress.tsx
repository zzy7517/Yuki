import { ProgressBar } from "ely/shadcn";
import type { JSX } from "nsh";

/** ELY draws the phase, optional readout and track, including the reduced-motion state. */
export function Progress(props: {
  label: string;
  value?: number;
  showPercent?: boolean;
}): JSX.Element {
  return (
    <ProgressBar
      label={props.label}
      size="small"
      variant={props.value === undefined ? "indeterminate" : "default"}
      value={props.value}
      format={props.showPercent === true ? "{value}%" : ""}
    />
  );
}
