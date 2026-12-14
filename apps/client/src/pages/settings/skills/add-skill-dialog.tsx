import type { SkillLibraryArgs, SkillView } from "@eta/client-contracts";
import type { TextStyle } from "nsh";
import { signal, View, windowSize } from "nsh";
import {
  colors,
  Fonts,
  monoFontFamily,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
} from "../../../components";
import { control, space } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  Button,
  dialogWidth,
  Field,
  Label,
  Modal,
  Segmented,
} from "../../../ui";
import {
  FolderBrowser,
  IconIconButton,
} from "../../projects/add/folder-browser";
import { Failure, skillFailure, type SkillFailure } from "./failure";

type Way = "folder" | "git";

/**
 * Add a skill to the library, from one of two places: a folder on the computer the library is
 * on (typed, or walked to with the folder browser that adds a project), or a git address with
 * the sub-folder and the branch or tag left to the repository when empty. The host fetches it,
 * so the button is busy from the press (docs/DESIGN.md §12); what it refused is said under the
 * form, and the dialog stays.
 */
export function AddSkillDialog(props: {
  phone: boolean;
  onAdded: (skill: SkillView) => void;
  onClose: () => void;
}) {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const fonts = Fonts();
  const way = signal<Way>("folder");
  const path = signal("");
  const url = signal("");
  const subPath = signal("");
  const ref = signal("");
  const saving = signal(false);
  const failure = signal<SkillFailure | undefined>(undefined);
  /** The folder browser stands in for the form while a folder is walked to. */
  const browsing = signal(false);
  const formHeight = () =>
    Math.min(dialogWidth.lg, windowSize().height - space[64] * 2);
  const valid = () =>
    way() === "folder" ? path().trim() !== "" : url().trim() !== "";
  /** A path or an address is machine text: the field takes the monospace face. */
  const monoField = (): TextStyle => ({
    fontFamily: monoFontFamily(fonts()),
    ...textStyle(type("small")),
  });
  async function add() {
    if (saving() || !valid()) return;
    saving.set(true);
    failure.set(undefined);
    const args: SkillLibraryArgs["add"] =
      way() === "folder"
        ? { source: "folder", path: path().trim() }
        : {
            source: "git",
            url: url().trim(),
            ...(ref().trim() === "" ? {} : { ref: ref().trim() }),
            ...(subPath().trim() === "" ? {} : { subPath: subPath().trim() }),
          };
    try {
      const result = await host.call("skillLibrary", "add", args);
      props.onAdded(result.skill);
    } catch (problem) {
      failure.set(skillFailure(problem));
    } finally {
      saving.set(false);
    }
  }
  const change = (set: (value: string) => void) => (value: string) => {
    set(value);
    failure.set(undefined);
  };
  const field = {
    height: props.phone ? control.touch : control.lg,
    paddingHorizontal: space[12],
    borderColor: c().strong,
  };
  const gitFields = () => (
    <View style={{ gap: space[8] }}>
      <Field
        label={uiText("libraryGitField")}
        placeholder={uiText("libraryGitPlaceholder")}
        value={url()}
        autoFocus
        onChange={change(url.set)}
        onSubmit={() => void add()}
        style={{ ...monoField(), ...field }}
      />
      <Field
        label={uiText("librarySubPathField")}
        placeholder={uiText("librarySubPathPlaceholder")}
        value={subPath()}
        onChange={change(subPath.set)}
        onSubmit={() => void add()}
        style={{ ...monoField(), ...field }}
      />
      <Field
        label={uiText("libraryRefField")}
        placeholder={uiText("libraryRefPlaceholder")}
        value={ref()}
        onChange={change(ref.set)}
        onSubmit={() => void add()}
        style={{ ...monoField(), ...field }}
      />
      <Label variant="small" tone="muted">
        {uiText("libraryGitOptionalHint")}
      </Label>
    </View>
  );
  const form = () => (
    <>
      <SmoothScroll
        style={{ maxHeight: props.phone ? undefined : formHeight() }}
      >
        <View style={{ gap: space[12], padding: space[16] }}>
          <Segmented
            options={[
              { value: "folder", label: uiText("libraryWayFolder") },
              { value: "git", label: uiText("libraryWayGit") },
            ]}
            value={way()}
            onChange={(next) => {
              way.set(next);
              failure.set(undefined);
            }}
          />
          <If when={way() === "folder"} else={gitFields()}>
            <View style={{ gap: space[4] }}>
              <View style={{ ...row, gap: space[8], alignItems: "center" }}>
                <Field
                  label={uiText("libraryFolderField")}
                  placeholder={uiText("libraryFolderPlaceholder")}
                  value={path()}
                  autoFocus
                  onChange={change(path.set)}
                  onSubmit={() => void add()}
                  style={{
                    ...monoField(),
                    ...field,
                    flex: 1,
                    minWidth: 0,
                  }}
                />
                <If when={host.can("places.list")}>
                  <IconIconButton
                    icon="folder"
                    label={uiText("apChooseFolder")}
                    onPress={() => browsing.set(true)}
                  />
                </If>
              </View>
              <Label variant="small" tone="muted">
                {uiText("libraryFolderHint")}
              </Label>
            </View>
          </If>
          <If when={failure()}>{(why) => <Failure failure={why()} />}</If>
        </View>
      </SmoothScroll>
      <View
        style={{
          padding: space[16],
          paddingTop: space[8],
          gap: space[8],
          ...(props.phone
            ? { flexDirection: "column-reverse" }
            : { ...row, justifyContent: "flex-end" }),
        }}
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
          label={uiText("libraryAdd")}
          tone="primary"
          size={props.phone ? control.touch : undefined}
          style={props.phone ? { justifyContent: "center" } : undefined}
          busy={saving()}
          disabled={!valid()}
          onPress={() => void add()}
        />
      </View>
    </>
  );
  return (
    <Modal
      title={uiText("libraryAdd")}
      phone={props.phone}
      sheet={props.phone}
      plainSheetHeader={props.phone}
      overPhoneNavigation
      dismissible={!saving()}
      onClose={props.onClose}
    >
      <If when={browsing()} else={form()}>
        <FolderBrowser
          machineId={undefined}
          phone={props.phone}
          start={path().trim() === "" ? undefined : path().trim()}
          confirmLabel={uiText("apChooseFolder")}
          chosenNote={(folder) =>
            uiText("libraryChosenNote", { path: folder.display })
          }
          fileNote={uiText("libraryBrowserFile")}
          onPick={(folder) => {
            path.set(folder.path);
            browsing.set(false);
          }}
          onCancel={() => browsing.set(false)}
        />
      </If>
    </Modal>
  );
}
