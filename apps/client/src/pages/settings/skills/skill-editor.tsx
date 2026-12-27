import {
  type TextStyle,
  cleanup,
  effect,
  keymap,
  signal,
  View,
  windowSize,
  type JSX,
} from "nsh";

import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  BackButton,
  Button,
  CloseButton,
  ConfirmDialog,
  dialogWidth,
  Field,
  Label,
  Modal,
  colors,
  Fonts,
  grow,
  monoFontFamily,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
  border,
  control,
  icon,
  space,
  weight,
} from "../../../ui";
import { createDismissable, shortcuts } from "../../../ui/behaviors";
import { createLatestRequest, useLibraryEffects } from "../library/controller";
import { Failure, skillFailure, type SkillFailure } from "./failure";

/** How tall the text stands off a phone: a file's worth of lines. */
const editorHeight = 480;

/**
 * `SKILL.md` as the library keeps it, in a field of its own face, saved with the button or with
 * Ctrl/Cmd+S. The open editor owns the draft until save or explicit discard,
 * even if the remote library reconnects and publishes a new snapshot.
 */
export function SkillEditor(props: {
  skillId: string;
  phone: boolean;
  onSaved?: (text: string) => void;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const { notify, online } = useLibraryEffects();
  const c = colors();
  const type = textFaces();
  const fonts = Fonts();
  const text = signal("");
  /** The text as the library has it; nothing until it was read, so nothing can be saved. */
  const saved = signal<string | undefined>();
  const saving = signal(false);
  const confirmingDiscard = signal(false);
  const failure = signal<SkillFailure | undefined>();
  const dirty = (): boolean => saved() !== undefined && text() !== saved();
  const requestClose = (): void => {
    if (saving()) {
      return;
    }
    if (dirty()) {
      confirmingDiscard.set(true);
    } else {
      props.onClose();
    }
  };
  const bodyHeight = (): number =>
    Math.min(editorHeight, windowSize().height - space[64] * 3);
  const readRequest = createLatestRequest();
  effect(() => {
    const id = props.skillId;
    const token = readRequest.next();
    void host.call("skills", "read", { id }).then(
      (result) => {
        if (!readRequest.isLatest(token)) {
          return;
        }
        failure.set(undefined);
        text.set(result.text);
        saved.set(result.text);
      },
      (problem: unknown) => {
        if (!readRequest.isLatest(token)) {
          return;
        }
        failure.set(skillFailure(problem));
      },
    );
  });
  async function save(): Promise<void> {
    if (!online() || saving() || !dirty()) {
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
      props.onSaved?.(sent);
      notify({ title: uiText("librarySaved") });
    } catch (problem) {
      failure.set(skillFailure(problem));
    } finally {
      saving.set(false);
    }
  }
  // The key saves wherever the focus is in the dialog, the field included.
  keymap.bind(shortcuts.save, () => void save(), { when: "always" });
  const mono: TextStyle = {
    fontFamily: monoFontFamily(fonts()),
    ...textStyle(type("small")),
    padding: space[12],
  };
  const actions = (
    <View
      style={{
        ...(props.phone
          ? { flexDirection: "column-reverse", gap: space[8] }
          : { ...row, justifyContent: "flex-end", gap: space[8] }),
      }}
    >
      <Button
        label={uiText("cancel")}
        exit
        tone="ghost"
        size={props.phone ? control.touch : undefined}
        style={props.phone ? { justifyContent: "center" } : undefined}
        disabled={saving()}
        onPress={requestClose}
      />
      <Button
        label={uiText("save")}
        tone="primary"
        size={props.phone ? control.touch : undefined}
        style={props.phone ? { justifyContent: "center" } : undefined}
        shortcut={props.phone ? undefined : shortcuts.save}
        busy={saving()}
        disabled={!online() || !dirty()}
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
      dismissible={!saving() && !dirty()}
      headerActions={
        !props.phone && dirty() ? (
          <CloseButton iconSize={icon.md} onPress={requestClose} />
        ) : undefined
      }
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
            onPress={requestClose}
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
            {uiText(online() ? "libraryEditorHint" : "reviewOffline")}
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
      <If when={dirty() && !confirmingDiscard()}>
        <DirtyEscapeGuard
          enabled={() => !saving()}
          onEscape={() => {
            confirmingDiscard.set(true);
          }}
        />
      </If>
      <If when={confirmingDiscard()}>
        <ConfirmDialog
          title={uiText("libraryUnsavedTitle")}
          description={uiText("libraryUnsavedBody")}
          confirmLabel={uiText("discard")}
          tone="danger"
          phone={props.phone}
          onConfirm={() => {
            confirmingDiscard.set(false);
            props.onClose();
          }}
          onClose={() => {
            confirmingDiscard.set(false);
          }}
        />
      </If>
    </Modal>
  );
}

function DirtyEscapeGuard(props: {
  enabled: () => boolean;
  onEscape: () => void;
}): JSX.Element {
  createDismissable({
    enabled: props.enabled,
    onDismiss: props.onEscape,
  });
  return <></>;
}
