import {
  colors,
  focusRing,
  row,
  Accordion,
  AccordionItem,
  AccordionHeader,
  AccordionTrigger,
  AccordionPanel,
  Label,
  radius,
  space,
  weight,
} from "../ui";
import { type JSX } from "nsh";

/** The height of a section's name, and of a row that says one thing about what the page is of. */
const railHeadHeight = 24;
export const propertyHeight = 32;

/**
 * A section of a page's rail: its name, a chevron, and what it holds when it is open. Folded, only
 * the name stands — the way what a project or a task is sits together in one column without a tab
 * each. The rail is where a page's facts are looked up, so its sections are named as a form's
 * fields are, and the page beside it is left to what is read.
 */
export function RailSection(props: {
  label: string;
  folded: boolean;
  onToggle: () => void;
  children?: JSX.Element;
}): JSX.Element {
  const c = colors();
  return (
    <Accordion
      value={props.folded ? [] : ["section"]}
      onValueChange={props.onToggle}
      style={{ paddingTop: space[4] }}
    >
      <AccordionItem value="section">
        <AccordionHeader>
          <AccordionTrigger
            accessibilityLabel={props.label}
            start={0}
            hoverStyle={{ backgroundColor: c().selected }}
            focusVisibleStyle={focusRing(c(), "inset")}
            style={{
              ...row,
              alignItems: "center",
              gap: space[4],
              height: railHeadHeight,
              minHeight: 0,
              paddingVertical: 0,
              paddingHorizontal: space[4],
              marginLeft: -space[4],
              borderRadius: radius.sm,
              cursor: "pointer",
            }}
          >
            <Label
              variant="small"
              weight={weight.strong}
              tone={props.folded ? "muted" : "ink"}
              lines={1}
            >
              {props.label}
            </Label>
          </AccordionTrigger>
        </AccordionHeader>
        <AccordionPanel reveal={false} start={0} end={0}>
          <If when={!props.folded}>{props.children}</If>
        </AccordionPanel>
      </AccordionItem>
    </Accordion>
  );
}
