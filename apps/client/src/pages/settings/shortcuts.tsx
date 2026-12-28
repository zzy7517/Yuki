import { type JSX, keymap, platform, signal, type TextStyle, View } from "nsh";
import { ShortcutInput } from "nsh/base";

import { uiText } from "../../i18n";
import {
  Button,
  Callout,
  colors,
  focusRing,
  grow,
  Label,
  monospaceFont,
  opacity,
  row,
  SettingGroup,
  SettingRow,
  SmoothScroll,
  textFaces,
  textSmoothing,
  textStyle,
  border,
  control,
  radius,
  space,
  weight,
} from "../../ui";
import { shortcuts } from "../../ui/behaviors/shortcuts";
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

/** Compact width for a customizable keycap input off a phone (on the 4px grid). */
const keycapInputWidth = 104;

/** High-contrast keycap colors for ShortcutInput across light and dark palettes. */
export function shortcutInputColors(
  c: ReturnType<ReturnType<typeof colors>>,
  state: { invalid: boolean; overridden: boolean; empty?: boolean },
): {
  color: string;
  backgroundColor: string;
  borderColor: string;
} {
  let borderColor = c.border;
  if (state.invalid) {
    borderColor = c.red;
  } else if (state.overridden) {
    borderColor = c.strong;
  }
  return {
    color: state.empty === true ? c.muted : c.ink,
    backgroundColor: c.surface,
    borderColor,
  };
}

function shortcutInputStyle(
  c: ReturnType<ReturnType<typeof colors>>,
  type: ReturnType<typeof textFaces>,
  state: {
    invalid: boolean;
    overridden: boolean;
    empty: boolean;
    phone: boolean;
    ready: boolean;
  },
): TextStyle {
  return {
    ...textStyle(type("small")),
    fontFamily: monospaceFont,
    fontSmoothing: textSmoothing(),
    fontWeight: weight.medium,
    textAlign: "center",
    justifyContent: "center",
    alignItems: "center",
    ...shortcutInputColors(c, state),
    borderWidth: border.hair,
    borderRadius: radius.sm,
    paddingHorizontal: space[8],
    height: state.phone ? control.lg : control.md,
    opacity: state.ready ? 1 : opacity.disabled,
    ...(state.phone ? { flex: 1 } : { width: keycapInputWidth }),
  };
}

type KeyToken = { key: string } | { literal: string };

interface BuiltinShortcutItem {
  id: string;
  name: string;
  hint?: string;
  keys: readonly KeyToken[];
}

function formatToken(token: KeyToken): string {
  return "literal" in token ? token.literal : keymap.label(token.key);
}

function shortcutNote(action: WorkspaceAction): string | undefined {
  const keys = defaultKeys(action).map((key) => keymap.label(key));
  if (shortcutOverrides()[action] !== undefined) {
    return uiText("shortcutDefault", { keys: keys.join(" / ") });
  }
  return keys.length > 1
    ? uiText("shortcutAlso", { keys: keys.slice(1).join(" / ") })
    : undefined;
}

/** Compact read-only keycap aligned with the Tone UI surface and mono stack. */
function Keycap(props: { text: string; testID?: string }): JSX.Element {
  const c = colors();
  return (
    <View
      testID={props.testID}
      style={{
        minWidth: control.md,
        height: control.sm,
        paddingHorizontal: space[8],
        borderRadius: radius.sm,
        borderWidth: border.hair,
        borderColor: c().border,
        backgroundColor: c().surface,
        justifyContent: "center",
        alignItems: "center",
        flexShrink: 0,
      }}
    >
      <Label variant="small" mono tone="ink" weight={weight.medium} lines={1}>
        {props.text}
      </Label>
    </View>
  );
}

function KeycapList(props: {
  id: string;
  tokens: readonly KeyToken[];
}): JSX.Element {
  return (
    <View
      testID={`builtin-shortcut-${props.id}`}
      style={{ ...row, gap: space[4], flexShrink: 0 }}
    >
      <Each
        of={props.tokens}
        key={(token) =>
          "literal" in token ? `lit:${token.literal}` : `key:${token.key}`
        }
      >
        {(token, index) => (
          <>
            <If when={index() > 0}>
              <Label variant="small" tone="faint">
                /
              </Label>
            </If>
            <Keycap text={formatToken(token())} />
          </>
        )}
      </Each>
    </View>
  );
}

function BuiltinGroup(props: {
  title: string;
  testID: string;
  items: readonly BuiltinShortcutItem[];
}): JSX.Element {
  return (
    <SettingGroup title={props.title} testID={props.testID}>
      <Each of={props.items} key={(item) => item.id}>
        {(item) => (
          <SettingRow name={item().name} hint={item().hint}>
            <KeycapList id={item().id} tokens={item().keys} />
          </SettingRow>
        )}
      </Each>
    </SettingGroup>
  );
}

function globalShortcutItems(): BuiltinShortcutItem[] {
  return [
    {
      id: "palette",
      name: uiText("shortcutPalette"),
      keys: [{ key: shortcuts.palette }],
    },
    {
      id: "zen",
      name: uiText("shortcutZen"),
      hint: uiText("shortcutZenHint"),
      keys: [{ key: shortcuts.zen }],
    },
    {
      id: "focusAreas",
      name: uiText("shortcutFocusAreas"),
      hint: uiText("shortcutFocusAreasHint", {
        keys: [
          keymap.label(shortcuts.focusNextBrowser),
          keymap.label(shortcuts.focusPrevBrowser),
        ].join(" / "),
      }),
      keys: [{ key: shortcuts.focusNext }, { key: shortcuts.focusPrev }],
    },
    {
      id: "dismiss",
      name: uiText("shortcutDismiss"),
      keys: [{ literal: "Esc" }],
    },
  ];
}

function chatShortcutItems(): BuiltinShortcutItem[] {
  return [
    {
      id: "chatFind",
      name: uiText("shortcutChatFind"),
      keys: [{ key: shortcuts.find }],
    },
    {
      id: "sendMessage",
      name: uiText("shortcutSendMessage"),
      keys: [{ key: shortcuts.send }],
    },
    {
      id: "newLine",
      name: uiText("shortcutNewLine"),
      keys: [{ key: shortcuts.newLine }],
    },
    {
      id: "modEnter",
      name: uiText("shortcutModEnter"),
      keys: [{ key: shortcuts.modEnter }],
    },
    {
      id: "acceptSuggestion",
      name: uiText("shortcutAcceptSuggestion"),
      hint: uiText("shortcutAcceptSuggestionHint"),
      keys: [{ key: shortcuts.acceptSuggestion }],
    },
    {
      id: "stopOrRecall",
      name: uiText("shortcutStopOrRecall"),
      hint: uiText("shortcutStopOrRecallHint"),
      keys: [{ literal: "Esc" }],
    },
  ];
}

function workspaceShortcutItems(): BuiltinShortcutItem[] {
  const items: BuiltinShortcutItem[] = [
    {
      id: "save",
      name: uiText("shortcutSave"),
      keys: [{ key: shortcuts.save }],
    },
  ];
  if (platform.os === "macos" || platform.os === "web") {
    items.push({
      id: "closeTab",
      name: uiText("shortcutCloseTab"),
      keys: [{ key: shortcuts.closeTab }],
    });
  }
  items.push(
    {
      id: "diffStep",
      name: uiText("shortcutDiffStep"),
      keys: [{ key: shortcuts.diffNext }, { key: shortcuts.diffPrev }],
    },
    {
      id: "reviewStep",
      name: uiText("shortcutReviewStep"),
      hint: uiText("shortcutAlso", {
        keys: [
          keymap.label(shortcuts.reviewPrevAlt),
          keymap.label(shortcuts.reviewNextAlt),
        ].join(" / "),
      }),
      keys: [
        { literal: shortcuts.reviewPrev },
        { literal: shortcuts.reviewNext },
      ],
    },
    {
      id: "cardQuick",
      name: uiText("shortcutCardQuick"),
      hint: uiText("shortcutCardQuickHint"),
      keys: [{ literal: "1-9" }, { key: shortcuts.send }, { literal: "Esc" }],
    },
  );
  return items;
}

export function ShortcutSettings(props: {
  phone?: boolean;
  header?: JSX.Element;
}): JSX.Element {
  const c = colors();
  const type = textFaces();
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
        <BuiltinGroup
          title={uiText("shortcutGroupGlobal")}
          testID="shortcuts-group-global"
          items={globalShortcutItems()}
        />
        <BuiltinGroup
          title={uiText("shortcutGroupChat")}
          testID="shortcuts-group-chat"
          items={chatShortcutItems()}
        />
        <SettingGroup
          title={uiText("shortcutNavigation")}
          testID="shortcuts-group-navigation"
          actions={
            <If when={canResetShortcuts()}>
              <Button
                label={uiText("shortcutResetAll")}
                size={control.sm}
                tone="ghost"
                onPress={() => {
                  void resetShortcuts();
                  error.set(undefined);
                }}
              />
            </If>
          }
        >
          <Each of={workspaceActions}>
            {(action) => {
              const overridden = (): boolean =>
                shortcutOverrides()[action()] !== undefined;
              const hasIssue = (): boolean => issue(action()) !== undefined;
              return (
                <SettingRow
                  wide
                  name={actionName(action())}
                  hint={shortcutNote(action())}
                  error={issue(action())}
                >
                  <View style={{ ...row, gap: space[8], flexShrink: 0 }}>
                    <If when={overridden()}>
                      <Button
                        testID={`reset-shortcut-${action()}`}
                        label={uiText("shortcutReset")}
                        tone="ghost"
                        size={props.phone === true ? control.lg : control.sm}
                        disabled={!shortcutsReady()}
                        onPress={() => {
                          change(action());
                        }}
                      />
                    </If>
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
                      focusStyle={{
                        borderColor: hasIssue() ? c().red : c().ink,
                        backgroundColor: c().input,
                        ...focusRing(c(), "ring"),
                      }}
                      style={shortcutInputStyle(c(), type, {
                        invalid: hasIssue(),
                        overridden: overridden(),
                        empty: (shortcutKeys(action())[0] ?? "") === "",
                        phone: props.phone === true,
                        ready: shortcutsReady(),
                      })}
                    />
                  </View>
                </SettingRow>
              );
            }}
          </Each>
        </SettingGroup>
        <Label
          variant="small"
          tone="muted"
          style={{
            paddingHorizontal: space[16],
            marginBottom: space[12],
          }}
        >
          {uiText("shortcutInstructions")}
        </Label>
        <BuiltinGroup
          title={uiText("shortcutGroupWorkspace")}
          testID="shortcuts-group-workspace"
          items={workspaceShortcutItems()}
        />
      </SettingsPageContainer>
    </SmoothScroll>
  );
}
