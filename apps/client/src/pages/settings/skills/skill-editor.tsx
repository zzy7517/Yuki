import type { TextStyle } from "nsh";
import { cleanup, effect, keymap, signal, View, windowSize } from "nsh";
import {
  colors,
  Fonts,
  grow,
  monoFontFamily,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
} from "../../../components";
import { showToast } from "../../../components/toast";
import {
  border,
  control,
  icon,
  space,
  weight,
} from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  BackButton,
  Button,
  dialogWidth,
  Field,
  Label,
  Modal,
} from "../../../ui";
import { Failure, skillFailure, type SkillFailure } from "./failure";

/** How tall the text stands off a phone: a file's worth of lines. */
const editorHeight = 480;

/**
 * `SKILL.md` as the library keeps it, in a field of its own face, saved with the button or with
 * Ctrl/Cmd+S. What is typed is kept until it is saved; the way out (Cancel, the close, Esc) is
 * quiet and asks nothing (docs/DESIGN.md §12). A new session reads what was saved; one that is
 * open does not.
 */
export function SkillEditor(props: {
  skillId: string;
  phone: boolean;
  onClose: () => void;
}) {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const fonts = Fonts();
  const text = signal("");
  /** The text as the library has it; nothing until it was read, so nothing can be saved. */
  const saved = signal<string | undefined>(undefined);
  const saving = signal(false);
  const failure = signal<SkillFailure | undefined>(undefined);
  const dirty = (): boolean => saved() !== undefined && text() !== saved();
  const bodyHeight = (): number =>
    Math.min(editorHeight, windowSize().height - space[64] * 3);
  effect(() => {
    let current = true;
    cleanup(() => {
      current = false;
    });
    void host.call("skills", "read", { id: props.skillId }).then(
      (result) => {
        if (!current) {
          return;
        }
        text.set(result.text);
        saved.set(result.text);
      },
      (problem: unknown) => {
        if (!current) {
          return;
        }
        failure.set(skillFailure(problem));
      },
    );
  });
  async function save(): Promise<void> {
    if (saving() || !dirty()) {
      return;
    }
    const sent = text();
    saving.set(true);
    failure.set(undefined);
    try {
      await host.call("skills", "save", {
        id: props.skillId,
        text: sent,
      });
      // What was typed meanwhile is still not saved.
      saved.set(sent);
      showToast({ title: uiText("librarySaved") });
    } catch (problem) {
      failure.set(skillFailure(problem));
    } finally {
      saving.set(false);
    }
  }
  // The key saves wherever the focus is in the dialog, the field included.
  keymap.bind("mod+s", () => void save(), { when: "always" });
  const mono: TextStyle = {
    fontFamily: monoFontFamily(fonts()),
    ...textStyle(type("small")),
    padding: space[12],
  };
  const actions = (
    <View
      style={
        props.phone
          ? { flexDirection: "column-reverse", gap: space[8] }
          : { ...row, justifyContent: "flex-end", gap: space[8] }
      }
    >
      <Button
        label={uiText("cancel")}
        exit
        tone="ghost"
        size={props.phone ? control.touch : undefined}
        style={props.phone ? { justifyContent: "center" } : undefined}
        disabled={saving()}
        onPress={props.onClose}
      />
      <Button
        label={uiText("save")}
        tone="primary"
        size={props.phone ? control.touch : undefined}
        style={props.phone ? { justifyContent: "center" } : undefined}
        shortcut={props.phone ? undefined : keymap.label("mod+s")}
        busy={saving()}
        disabled={!dirty()}
        onPress={() => void save()}
      />
    </View>
  );
  return (
    <Modal
      title={uiText("libraryEditFile")}
      phone={props.phone}
      phonePage={props.phone}
      hideHeader={props.phone}
      height={props.phone ? "100%" : undefined}
      width={dialogWidth.xl}
      onClose={props.onClose}
    >
      <If when={props.phone}>
        <View
          style={{
            ...row,
            height: space[48],
            flexShrink: 0,
            gap: space[4],
            paddingHorizontal: space[8],
            borderBottomWidth: border.hair,
            borderColor: c().border,
          }}
        >
          <BackButton
            size={control.touch}
            iconSize={icon.md}
            onPress={props.onClose}
          />
          <Label weight={weight.strong} lines={1} style={{ flex: 1 }}>
            {uiText("libraryEditFile")}
          </Label>
        </View>
      </If>
      {/* Off a phone the dialog is as tall as what is in it: a share of a height it does not
          have would be nothing, and the dialog would close to its title. */}
      <SmoothScroll
        style={
          props.phone
            ? grow
            : { maxHeight: windowSize().height - space[64] * 2 }
        }
        scrollbar={false}
      >
        <View style={{ gap: space[8], padding: space[16] }}>
          <Label variant="small" tone="muted">
            {uiText("libraryEditorHint")}
          </Label>
          <Field
            label={uiText("libraryEditFile")}
            value={text()}
            multiline
            readonly={saved() === undefined}
            onChange={text.set}
            style={{
              ...mono,
              height: props.phone ? editorHeight : bodyHeight(),
              borderColor: c().strong,
              textAlignVertical: "top",
            }}
          />
          <If when={failure()}>{(why) => <Failure failure={why()} />}</If>
          {actions}
        </View>
      </SmoothScroll>
    </Modal>
  );
}
