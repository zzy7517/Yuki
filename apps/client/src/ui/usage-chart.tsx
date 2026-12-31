import { type JSX, computed } from "nsh";
import { Arc, Plot } from "shadcn-nsh/plot";
import { colors } from "./theme";

const turn = 2 * Math.PI;

export function CompositionRing(props: {
  slices: readonly { share: number; color: string }[];
  size: number;
  label: string;
}): JSX.Element {
  const c = colors();
  // Match the original 168pt artboard with a 24pt stroke centered at radius 64.
  const inner = (): number => props.size * (52 / 168);
  const outer = (): number => props.size * (76 / 168);
  const arcs = computed(() => {
    const gapFraction = props.slices.length > 1 ? 0.008 : 0;
    let offset = 0;
    return props.slices.map((slice) => {
      const start = offset;
      offset += slice.share;
      return {
        start: start * turn,
        end: (start + Math.max(0.004, slice.share - gapFraction)) * turn,
        color: slice.color,
      };
    });
  });
  return (
    <Plot
      data={arcs()}
      interactive={false}
      accessibilityLabel={props.label}
      style={{ width: props.size, height: props.size }}
    >
      <Arc
        innerRadius={inner()}
        outerRadius={outer()}
        style={{ fill: c().heatEmpty }}
      />
      <Each of={arcs()} key="index">
        {(arc) => (
          <Arc
            innerRadius={inner()}
            outerRadius={outer()}
            startAngle={arc().start}
            endAngle={arc().end}
            style={{ fill: arc().color }}
          />
        )}
      </Each>
    </Plot>
  );
}
