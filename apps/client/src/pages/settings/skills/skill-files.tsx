import type { SkillFileView } from "@yuki/client-contracts";
import {
  type JSX,
  type TextStyle,
  effect,
  signal,
  untracked,
  View,
  windowSize,
} from "nsh";

import { canHover } from "../../../ui/pointer";

import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  BackButton,
  Button,
  dialogWidth,
  Field,
  Label,
  Modal,
  SettingCell,
  colors,
  Fonts,
  grow,
  monoFontFamily,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
  hoverFade,
  control,
  icon,
  space,
  weight,
} from "../../../ui";
import { createPressable } from "../../../ui/behaviors";
import { createLatestRequest } from "../library/controller";
import { Failure, skillFailure, type SkillFailure } from "./failure";

/** How tall a file stands off a phone: a screen's worth of lines. */
const viewerHeight = 480;

/** A file's size as a row says it. */
const sizeOf = (size: number): string =>
  size < 1024 ? `${size} B` : `${(size / 1024).toFixed(1)} KB`;

/**
 * The files of a skill's folder, each opened to be read as it is. `SKILL.md` is the skill's own
 * file, and opens in the editor; nothing else is written from here. Another file is read where
 * the list puts the editor: a page of its own over the skill's on a phone, which a dialog
 * opened from inside another does not make.
 */
export function SkillFiles(props: {
  skillId: string;
  onEdit?: () => void;
  onRead: (path: string) => void;
}): JSX.Element {
  const host = useHost();
  const files = signal<readonly SkillFileView[] | undefined>();
  const open = (path: string): void => {
    if (path === "SKILL.md" && props.onEdit !== undefined) {
      props.onEdit();
    } else {
      props.onRead(path);
    }
  };
  async function listFiles(id: string): Promise<void> {
    try {
      const result = await host.call("skills", "files", { id });
      files.set(result.files);
    } catch {
      files.set([]);
    }
  }
  effect(() => {
    const id = props.skillId;
    untracked(() => {
      void listFiles(id);
    });
  });
  return (
    <SettingCell>
      <View style={{ paddingVertical: space[8] }}>
        <Each of={files() ?? []} key={(one) => one.path}>
          {(one) => (
            <FileRow
              file={one()}
              edited={props.onEdit !== undefined && one().path === "SKILL.md"}
              onOpen={() => {
                open(one().path);
              }}
            />
          )}
        </Each>
        <If when={files() !== undefined && files()?.length === 0}>
          <View style={{ paddingHorizontal: space[16] }}>
            <Label variant="small" tone="muted">
              {uiText("libraryNoFiles")}
            </Label>
          </View>
        </If>
      </View>
    </SettingCell>
  );
}

/** One file of the folder: its path from the folder, its size, and what pressing it does. */
function FileRow(props: {
  file: SkillFileView;
  /** It is the skill's own file, which is edited, not only read. */
  edited: boolean;
  onOpen: () => void;
}): JSX.Element {
  const c = colors();
  const press = createPressable({ onPress: props.onOpen });
  return (
    <View
      testID={`skill-file-${props.file.path}`}
      role="button"
      accessibilityLabel={uiText(
        props.edited ? "libraryFileEdit" : "libraryFileRead",
        { path: props.file.path },
      )}
      accessibilityState={press.accessibilityState()}
      onMouseEnter={press.onMouseEnter}
      onMouseLeave={press.onMouseLeave}
      onPress={press.press}
      hoverStyle={press.hoverStyle()}
      focusVisibleStyle={press.focusVisibleStyle()}
      style={{
        ...row,
        gap: space[8],
        minHeight: space[32],
        paddingHorizontal: space[16],
        cursor: "pointer",
        ...(canHover ? hoverFade() : {}),
      }}
    >
      <Label variant="small" mono lines={1} style={{ flex: 1, minWidth: 0 }}>
        {props.file.path}
      </Label>
      <Label variant="caption" tone="muted" lines={1}>
        {sizeOf(props.file.size)}
      </Label>
      <If when={props.edited}>
        <Label variant="small" tone="muted" lines={1}>
          {uiText("edit")}
        </Label>
      </If>
    </View>
  );
}

/** Another file of the folder, as it is: read, never written. */
export function FileViewer(props: {
  skillId: string;
  path: string;
  phone: boolean;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const fonts = Fonts();
  const text = signal("");
  const failure = signal<SkillFailure | undefined>();
  const bodyHeight = (): number =>
    Math.min(viewerHeight, windowSize().height - space[64] * 3);
  const readRequest = createLatestRequest();
  effect(() => {
    const { skillId, path } = props;
    const token = readRequest.next();
    void host.call("skills", "readFile", { id: skillId, path }).then(
      (result) => {
        if (!readRequest.isLatest(token)) {
          return;
        }
        failure.set(undefined);
        text.set(result.text);
      },
      (problem: unknown) => {
        if (!readRequest.isLatest(token)) {
          return;
        }
        failure.set(skillFailure(problem));
      },
    );
  });
  const mono: TextStyle = {
    fontFamily: monoFontFamily(fonts()),
    ...textStyle(type("small")),
    padding: space[12],
  };
  return (
    <Modal
      title={props.path}
      subtitle={uiText("libraryFileReadOnly")}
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
          }}
        >
          <BackButton
            size={control.touch}
            iconSize={icon.md}
            onPress={props.onClose}
          />
          <Label weight={weight.strong} lines={1} style={{ flex: 1 }}>
            {props.path}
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
          <Field
            label={props.path}
            value={text()}
            multiline
            readonly
            onChange={() => undefined}
            style={{
              ...mono,
              height: props.phone ? viewerHeight : bodyHeight(),
              borderColor: c().strong,
              textAlignVertical: "top",
            }}
          />
          <If when={failure()}>{(why) => <Failure failure={why()} />}</If>
          <Button label={uiText("done")} onPress={props.onClose} />
        </View>
      </SmoothScroll>
    </Modal>
  );
}
