import type { JSX } from "nsh";
import { FileInput, FileInputTrigger } from "shadcn-nsh/file-input";
import { Icon, Label } from "./text";
import { row } from "./theme";
import { control, icon, space } from "./tokens";

/** Import one file. The caller owns the data and the picker retains no selection. */
export function FileButton(props: {
  label: string;
  accept: string;
  onFile: (file: File) => void;
}): JSX.Element {
  return (
    <FileInput
      accept={props.accept}
      value={[]}
      onValueChange={(files) => {
        const file = files[0]?.file;
        if (file) {
          props.onFile(file);
        }
      }}
    >
      <FileInputTrigger
        variant="ghost"
        size="sm"
        accessibilityLabel={props.label}
        style={{
          ...row,
          height: control.sm,
          minHeight: 0,
          paddingHorizontal: space[8],
          gap: space[4],
        }}
      >
        <Icon name="download" size={icon.sm} />
        <Label variant="small">{props.label}</Label>
      </FileInputTrigger>
    </FileInput>
  );
}
