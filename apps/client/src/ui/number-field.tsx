import { type JSX, View } from "nsh";
import { NumberInput } from "shadcn-nsh/number-input";
import { Label } from "shadcn-nsh/label";
import { space } from "./tokens";

/** Nullable numeric settings. Text drafts with custom validation stay in Field. */
export function NumberField(props: {
  id: string;
  label: string;
  placeholder: string;
  value: number | null;
  onChange: (value: number | null) => void;
}): JSX.Element {
  return (
    <View style={{ gap: space[4] }}>
      <Label htmlFor={props.id}>{props.label}</Label>
      <NumberInput
        id={props.id}
        accessibilityLabel={props.label}
        value={props.value}
        placeholder={props.placeholder}
        onValueChange={props.onChange}
      />
    </View>
  );
}
