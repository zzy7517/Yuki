import { View } from "nsh";
import { Button, Icon, Label, row, Selectable } from "../../components";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";

/** The words of a region that is still reading, and of one that could not read. */
export const readingWords = () => uiText("workspaceLoading");
export const failedWords = () => uiText("workspaceFailed");

/**
 * A failure under something that is already shown: the list is there and reading it again did
 * not go, or a file was opened and could not be read. With the way to try again where there is
 * one.
 */
export function FailureLine(props: { text: string; retry?: () => void }) {
  return (
    <View
      role="alert"
      style={{
        ...row,
        alignItems: "center",
        gap: space[8],
        paddingHorizontal: space[4],
        paddingVertical: space[4],
      }}
    >
      <Icon name="warning" tone="red" size={icon.sm} />
      <Selectable style={{ flex: 1, minWidth: 0 }}>
        <Label variant="small" tone="red">
          {props.text}
        </Label>
      </Selectable>
      <If when={props.retry !== undefined}>
        <Button
          label={uiText("workspaceRetry")}
          tone="plain"
          size={control.sm}
          onPress={props.retry!}
        />
      </If>
    </View>
  );
}
