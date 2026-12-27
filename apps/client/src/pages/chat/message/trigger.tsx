import { type JSX, View } from "nsh";
import {
  colors,
  Popover,
  focusRing,
  space,
  radius,
  Label,
  Compact,
} from "../../../ui";
import { uiText } from "../../../i18n";

export function InsertTrigger(props: {
  canInsert: boolean;
  inserting?: boolean;
  align?: "start" | "end";
  onInsert: () => void;
  onInsertClose?: () => void;
  insertPanel?: () => JSX.Element;
}): JSX.Element {
  const c = colors();
  return (
    <If when={props.canInsert || props.inserting}>
      <Popover
        open={props.inserting ?? false}
        placement="bottom"
        align={props.align ?? "end"}
        offset={6}
        margin={8}
        onOpenChange={(open) => {
          if (open) {
            props.onInsert();
          } else {
            props.onInsertClose?.();
          }
        }}
        trigger={
          <View
            role="button"
            accessibilityLabel={uiText("insertMessage")}
            hoverStyle={{ borderColor: c().ink }}
            focusVisibleStyle={focusRing(c())}
            style={{
              paddingVertical: 1,
              paddingHorizontal: space[8],
              borderWidth: 1,
              borderColor: props.inserting === true ? c().ink : c().border,
              borderRadius: radius.sm,
              cursor: "pointer",
            }}
          >
            <Label
              variant="caption"
              tone={props.inserting === true ? "ink" : "muted"}
            >
              {uiText("insert")}
            </Label>
          </View>
        }
      >
        <Compact>{props.insertPanel?.()}</Compact>
      </Popover>
    </If>
  );
}
