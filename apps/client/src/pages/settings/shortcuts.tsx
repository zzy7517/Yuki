import { type JSX, keymap, signal, View } from "nsh";
import { ShortcutInput } from "nsh/base";
import {
  Button,
  colors,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { border, control, radius, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { Callout, settingFieldStyle, SettingGroup, SettingRow } from "../../ui";
import {
  actionName,
  canResetShortcuts,
  defaultKeys,
  resetShortcuts,
  setShortcut,
  shortcutKeys,
  shortcutOverrides,
  shortcutProblem,
  shortcutsReady,
  type WorkspaceAction,
  workspaceActions,
} from "../../ui/behaviors/workspace-shortcuts";
import { SettingsPageContainer } from "./layout";

function shortcutNote(action: WorkspaceAction): string | undefined {
  const keys = defaultKeys(action).map((key) => keymap.label(key));
  if (shortcutOverrides()[action] !== undefined) {
    return uiText("shortcutDefault", { keys: keys.join(" / ") });
  }
  return keys.length > 1
    ? uiText("shortcutAlso", { keys: keys.slice(1).join(" / ") })
    : undefined;
}

export function ShortcutSettings(props: {
  phone?: boolean;
  header?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const error = signal<{ action: WorkspaceAction; text: string }>();
  const issue = (action: WorkspaceAction): string | undefined =>
    error()?.action === action ? error()?.text : undefined;
  function change(action: WorkspaceAction, value?: string): void {
    const text = setShortcut(action, value);
    error.set(text !== undefined ? { action, text } : undefined);
  }
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <SettingsPageContainer phone={props.phone}>
        {props.header}
        <If when={shortcutProblem()}>
          {(message) => <Callout tone="danger" title={message()} />}
        </If>
        <SettingGroup
          title={uiText("shortcutNavigation")}
          actions={
            <Button
              label={uiText("shortcutResetAll")}
              size={control.sm}
              tone="ghost"
              disabled={!canResetShortcuts()}
              onPress={() => {
                void resetShortcuts();
                error.set(undefined);
              }}
            />
          }
        >
          <Each of={workspaceActions}>
            {(action) => (
              <SettingRow
                wide
                name={actionName(action())}
                hint={shortcutNote(action())}
                error={issue(action())}
              >
                <View style={{ ...row, gap: space[8] }}>
                  <ShortcutInput
                    testID={`shortcut-${action()}`}
                    accessibilityLabel={actionName(action())}
                    disabled={!shortcutsReady()}
                    value={shortcutKeys(action())[0] ?? ""}
                    placeholder={uiText("shortcutEmpty")}
                    onFocus={() => {
                      error.set(undefined);
                    }}
                    onChange={({ value }) => {
                      change(action(), value);
                    }}
                    focusStyle={{ borderColor: c().ink }}
                    style={{
                      ...settingFieldStyle(
                        undefined,
                        issue(action()) !== undefined,
                      ),
                      ...(props.phone === true
                        ? { flex: 1, width: undefined }
                        : {}),
                      borderWidth: border.hair,
                      borderRadius: radius.md,
                      backgroundColor: c().input,
                    }}
                  />
                  <Button
                    testID={`reset-shortcut-${action()}`}
                    label={uiText("shortcutReset")}
                    tone="ghost"
                    size={props.phone === true ? control.lg : control.sm}
                    disabled={
                      !shortcutsReady() ||
                      shortcutOverrides()[action()] === undefined
                    }
                    onPress={() => {
                      change(action());
                    }}
                  />
                </View>
              </SettingRow>
            )}
          </Each>
        </SettingGroup>
        <Label
          variant="small"
          tone="muted"
          style={{ paddingHorizontal: space[16] }}
        >
          {uiText("shortcutInstructions")}
        </Label>
      </SettingsPageContainer>
    </SmoothScroll>
  );
}
