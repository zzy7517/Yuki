import {
  type LocalTheme,
  addLocalTheme,
  localId,
  localTheme,
  localThemes,
  removeLocalTheme,
  themeFile,
} from "../../components/local-themes";
import { type PaletteId, onlyMode } from "../../components/palettes";
import { type JSX, colorScheme, effect, signal, View } from "nsh";

import { palette } from "../../components";
import { ElementPicking } from "../../ui/element-picker";

import { showToast, undoMs } from "../../components/toast";

import { languageChoices, LanguageSettings, uiText, useText } from "../../i18n";
import { pictureModes, PictureModes } from "../../services/picture-mode";
import {
  Card,
  CopyButton,
  Modal,
  Segmented,
  SettingGroup,
  settingFieldStyle,
  SettingRow,
  settingTriggerStyle,
  SettingTitle,
  ActionItem,
  ActionMenu,
  Button,
  Field,
  Fonts,
  grow,
  Label,
  row,
  SmoothScroll,
  ToggleSwitch,
  control,
  icon,
  space,
} from "../../ui";
import { chatWidths, type ChatWidth } from "../tasks/reading-column";
import { SettingsPageContainer } from "./layout";
import { pickThemeFile, rolesOf } from "./theme-file";
import { ThemeTile } from "./theme-preview";

const themeLabels = {
  system: "system",
  light: "light",
  dark: "dark",
} as const;
export type Theme = keyof typeof themeLabels;
const widthLabels = {
  compact: "narrow",
  comfortable: "comfortable",
  standard: "standard",
  wide: "full",
} as const;
export type { ChatWidth };
/** A font's field: a font's name is short, and the line under its name wants the rest. */
const fontFieldWidth = 144;
/** How tall the box holding an exported theme's file is, to scroll in. */
const fileBoxHeight = 160;
export interface AppearanceProps {
  theme: Theme;
  onTheme: (mode: Theme) => void;
  paletteId: PaletteId;
  onPalette: (id: PaletteId) => void;
  chatWidth: ChatWidth;
  onChatWidth: (width: ChatWidth) => void;
  chatRail: boolean;
  onChatRail: (on: boolean) => void;
  onFonts: (fonts: { interface: string; mono: string }) => void;
}

/** A setting named by its `title`, choosing from `choices` with a menu that shows the chosen
 * one; `set` is told the choice. */
function ChoiceRow<T extends string>(props: {
  title: string;
  hint?: string;
  choices: readonly T[];
  value: T;
  name: (choice: T) => string;
  displayValue?: string;
  set: (choice: T) => void;
}): JSX.Element {
  return (
    <SettingRow name={props.title} hint={props.hint} wide>
      <ActionMenu
        label={props.title}
        value={props.displayValue ?? props.name(props.value)}
        triggerStyle={settingTriggerStyle()}
      >
        <Each of={props.choices}>
          {(option) => (
            <ActionItem
              label={props.name(option())}
              checked={option() === props.value}
              onSelect={() => {
                props.set(option());
              }}
            />
          )}
        </Each>
      </ActionMenu>
    </SettingRow>
  );
}

/** A font named by its `title`, typed as the name of a font on this computer; kept when the
 * field is left or its entry sent, refused (and said so under the name) when it is not a name. */
function FontRow(props: {
  kind: "interface" | "mono";
  onFonts: AppearanceProps["onFonts"];
}): JSX.Element {
  const text = useText();
  const fonts = Fonts();

  const name = (): string => fonts()[props.kind];
  const draft = signal(name());
  const invalid = signal(false);
  const mono = (): boolean => props.kind === "mono";
  const title = () => text(mono() ? "monoFont" : "interfaceFont");
  effect(() => {
    draft.set(name());
  });

  function commit(): void {
    const value = draft().trim();
    if (!/^[\p{L}\p{N}\p{M} ._-]{0,64}$/u.test(value)) {
      invalid.set(true);
      return;
    }
    invalid.set(false);
    draft.set(value);
    if (value !== name()) {
      props.onFonts({ ...fonts(), [props.kind]: value });
    }
  }

  return (
    <SettingRow
      name={title()}
      wide
      hint={text(mono() ? "monoFontHint" : "interfaceFontHint")}
      error={invalid() ? text("invalidFont") : undefined}
    >
      <Field
        label={title()}
        placeholder={mono() ? text("shippedMonoFont") : text("shippedFont")}
        value={draft()}
        maxLength={128}
        invalid={invalid()}
        onChange={(value) => {
          draft.set(value);
          invalid.set(false);
        }}
        onBlur={commit}
        onSubmit={commit}
        style={settingFieldStyle(fontFieldWidth, invalid())}
      />
    </SettingRow>
  );
}

function ToggleRow(props: {
  title: string;
  hint?: string;
  checked: boolean;
  set: (checked: boolean) => void;
}): JSX.Element {
  return (
    <SettingRow name={props.title} hint={props.hint}>
      <ToggleSwitch
        label={props.title}
        checked={props.checked}
        onChange={props.set}
      />
    </SettingRow>
  );
}

/** `message` with its `{{name}}` places filled. */
function say(message: string, values: Record<string, string>): string {
  return message.replaceAll(
    /\{\{(\w+)\}\}/gu,
    (_, name: string) => values[name] ?? "",
  );
}

const hasLocalThemes = (): boolean => localThemes().length > 0;

export function Appearance(
  props: AppearanceProps & { phone: boolean; header?: JSX.Element },
): JSX.Element {
  const text = useText();
  const language = LanguageSettings();
  const picker = ElementPicking();
  const pictures = PictureModes();
  /** The theme whose file is shown, to copy or send. */
  const exporting = signal<LocalTheme | undefined>();
  const phone = props.phone;
  const fixedMode = (): ("light" | "dark") | undefined =>
    onlyMode(props.paletteId);
  const modeNote = (mode: "light" | "dark" | undefined) =>
    mode && text(mode === "light" ? "themeLightOnly" : "themeDarkOnly");
  const builtInName = (): string => `${text("light")} / ${text("dark")}`;
  /** Only export color sets the theme actually provides. */
  const chosenFile = (): LocalTheme =>
    localTheme(props.paletteId) ?? {
      id: "local-export",
      name: builtInName(),
      light: rolesOf(palette("light", props.paletteId)),
      dark: rolesOf(palette("dark", props.paletteId)),
    };
  async function importTheme(): Promise<void> {
    const read = await pickThemeFile();
    if (read === undefined) {
      return;
    }
    if ("problem" in read) {
      showToast({
        title: text("themeImportNotTheme"),
        body: read.problem,
        tone: "red",
      });
      return;
    }
    // Chosen at once: the theme is on the list now, and the window shows what it reads like.
    props.onPalette(
      localId(
        addLocalTheme({
          ...read.theme,
          name: read.theme.name || text("themeImported"),
        }),
      ),
    );
  }
  function removeTheme(theme: LocalTheme): void {
    removeLocalTheme(theme.id);
    if (props.paletteId === localId(theme)) {
      props.onPalette("default");
    }
    // Taken back until the toast goes: the theme is only a few colors, but they are the user's.
    showToast({
      title: say(text("themeRemovedToast"), { name: theme.name }),
      duration: undoMs,
      action: {
        label: uiText("undo"),
        onPress: () => {
          addLocalTheme(theme);
        },
      },
    });
  }
  const mode = (): "light" | "dark" =>
    props.theme === "system" ? colorScheme() : props.theme;
  const tiles = (): JSX.Element[] => {
    // With only the built-in pair, the previews directly choose a mode.
    if (!hasLocalThemes()) {
      return (["light", "dark"] as const).map((choice) => (
        <ThemeTile
          label={text(choice)}
          id="default"
          mode={choice}
          selected={mode() === choice}
          phone={phone}
          onPress={() => {
            props.onTheme(choice);
          }}
        />
      ));
    }
    const built = (
      <ThemeTile
        label={builtInName()}
        id="default"
        mode={mode()}
        selected={props.paletteId === "default"}
        phone={phone}
        onPress={() => {
          props.onPalette("default");
        }}
      />
    );
    const own = localThemes().map((theme) => (
      <ThemeTile
        label={theme.name}
        id={localId(theme)}
        mode={mode()}
        selected={props.paletteId === localId(theme)}
        phone={phone}
        note={modeNote(onlyMode(localId(theme)))}
        onPress={() => {
          props.onPalette(localId(theme));
        }}
        onRemove={() => {
          removeTheme(theme);
        }}
      />
    ));
    return [built, ...own];
  };
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <SettingsPageContainer phone={phone}>
        {props.header}
        <SettingGroup>
          <If
            when={hasLocalThemes()}
            else={
              <ToggleRow
                title={text("system")}
                checked={props.theme === "system"}
                set={(follow) => {
                  props.onTheme(follow ? "system" : colorScheme());
                }}
              />
            }
          >
            <SettingRow name={text("colorMode")} wide>
              <If
                when={!fixedMode()}
                else={
                  <Label variant="small" tone="muted">
                    {modeNote(fixedMode())}
                  </Label>
                }
              >
                <Segmented
                  subtle
                  boldActive
                  height={phone ? control.lg : control.md}
                  value={props.theme}
                  onChange={props.onTheme}
                  options={[
                    { value: "system", label: text("system") },
                    { value: "light", label: text("light") },
                    { value: "dark", label: text("dark") },
                  ]}
                />
              </If>
            </SettingRow>
          </If>
        </SettingGroup>
        <SettingTitle
          title={text("theme")}
          actions={
            <View style={{ ...row, gap: space[4] }}>
              <Button
                label={text("themeImport")}
                icon="download"
                tone="ghost"
                size={control.sm}
                iconSize={icon.sm}
                onPress={() => void importTheme()}
              />
              <Button
                label={text("themeExport")}
                icon="external"
                tone="ghost"
                size={control.sm}
                iconSize={icon.sm}
                onPress={() => {
                  exporting.set(chosenFile());
                }}
              />
            </View>
          }
        />
        <View
          style={{
            paddingHorizontal: space[16],
            gap: space[8],
            marginBottom: space[16],
          }}
        >
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              marginHorizontal: -space[4],
            }}
          >
            {tiles()}
          </View>
        </View>
        <SettingGroup
          title={language ? uiText("settingsLanguageAndFonts") : text("fonts")}
        >
          <If when={language}>
            {(setting) => (
              <ChoiceRow
                title={text("language")}
                choices={languageChoices}
                value={setting().preference()}
                name={(choice) =>
                  choice === "system"
                    ? text("languageSystem")
                    : choice === "zh"
                      ? "简体中文"
                      : "English"
                }
                displayValue={
                  setting().language() === "en" ? "English" : "简体中文"
                }
                set={setting().set}
              />
            )}
          </If>
          <FontRow kind="interface" onFonts={props.onFonts} />
          <FontRow kind="mono" onFonts={props.onFonts} />
        </SettingGroup>
        <SettingGroup title={text("chat")}>
          <ChoiceRow
            title={text("chatWidth")}
            hint={text(
              !phone && props.chatWidth === "comfortable"
                ? "comfortableWidthHint"
                : "chatWidthHint",
            )}
            choices={chatWidths}
            value={props.chatWidth}
            name={(width) => text(widthLabels[width])}
            set={props.onChatWidth}
          />
          <ChoiceRow
            title={text("picturesInMessages")}
            hint={text("picturesInMessagesHint")}
            choices={pictureModes}
            value={pictures.mode()}
            name={(selectedMode) =>
              text(
                selectedMode === "compact"
                  ? "picturesCompact"
                  : "picturesExpanded",
              )
            }
            set={pictures.set}
          />
          <ToggleRow
            title={text("conversationRail")}
            hint={text("conversationRailHint")}
            checked={props.chatRail}
            set={props.onChatRail}
          />
        </SettingGroup>
        <If when={picker}>
          {(setting) => (
            <SettingGroup>
              <ToggleRow
                title={text("elementPicker")}
                hint={text("elementPickerHint")}
                checked={setting().enabled()}
                set={setting().set}
              />
            </SettingGroup>
          )}
        </If>
      </SettingsPageContainer>
      <If when={exporting()}>
        {(theme) => (
          <Modal
            title={text("themeExport")}
            phone={phone}
            sheet={phone}
            compact={!phone}
            dismissible
            onClose={() => {
              exporting.set(undefined);
            }}
          >
            <View style={{ gap: space[8], paddingTop: space[8] }}>
              <Label variant="small" tone="muted">
                {text("themeExportBody")}
              </Label>
              <Card
                surface="canvas"
                padding={space[8]}
                style={{ height: fileBoxHeight }}
              >
                <SmoothScroll scrollbar={false} style={grow}>
                  <Label variant="small" mono>
                    {themeFile(theme())}
                  </Label>
                </SmoothScroll>
              </Card>
              <View
                style={{ ...row, justifyContent: "flex-end", gap: space[8] }}
              >
                <CopyButton
                  label={uiText("copy")}
                  value={() => themeFile(theme())}
                />
              </View>
            </View>
          </Modal>
        )}
      </If>
    </SmoothScroll>
  );
}
