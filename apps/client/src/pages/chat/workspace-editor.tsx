import {
  workspaceImageSource,
  type WorkspaceFileView,
  type WorkspaceImage,
} from "@yuki/client-contracts";
import { Lightbox } from "../../components/picture-viewer";
import { Image, type JSX, keymap, signal, View } from "nsh";

import { uiText } from "../../i18n";
import { shortcuts } from "../../ui/behaviors";
import {
  ConfirmDialog,
  Button,
  grow,
  Label,
  row,
  Screen,
  control,
  space,
} from "../../ui";
import { WorkspaceCode } from "./workspace-code";
import {
  CodeActions,
  CodeResults,
  createCodeNavigation,
  type NavigationState,
} from "./workspace-navigation";
import type { FileViewState } from "./workspace-diff";
import { FailureLine } from "./workspace-failure";
import { opensOnDiff, workspaceProblem } from "./workspace-policy";
import { content, type WorkspaceState } from "./workspace-state";

export type EditorState = FileViewState &
  NavigationState &
  Pick<
    WorkspaceState,
    | "activeStatus"
    | "dirty"
    | "disk"
    | "file"
    | "issue"
    | "reload"
    | "save"
    | "saving"
    | "showDiff"
    | "startEditing"
    | "text"
    | "update"
    | "visit"
  >;

function ImagePreview(props: {
  path: string;
  image: WorkspaceImage;
}): JSX.Element {
  const index = signal<number>();
  const failed = signal(false);
  const { width, height } = props.image;
  const src = workspaceImageSource(props.path, props.image);
  const pictures = [
    {
      key: props.path,
      caption: props.path,
      size: { width, height },
      src: () => src,
      failed,
    },
  ];
  return (
    <If
      when={src && !failed()}
      else={
        <Label variant="small" tone="muted" style={{ padding: space[8] }}>
          {uiText("pictureFailed")}
        </Label>
      }
    >
      <View
        role="button"
        testID="workspace-image"
        accessibilityLabel={uiText("openPictureNamed", { name: props.path })}
        style={{ ...grow, margin: space[8], cursor: "zoom-in" }}
        onPress={() => {
          index.set(0);
        }}
      >
        <Image
          src={src}
          fadeDuration={0}
          style={{ ...grow, objectFit: "contain" }}
          onError={() => {
            failed.set(true);
          }}
        />
      </View>
      <Lightbox pictures={() => pictures} index={index} onIndex={index.set} />
    </If>
  );
}

/** Why a file whose words are shown cannot be written from here. */
function readOnlyReason(file: WorkspaceFileView): string {
  return uiText(
    file.kind === "missing"
      ? "workspaceDeleted"
      : file.kind === "binary"
        ? "workspaceFileBinary"
        : file.truncated
          ? "workspaceFileTooBig"
          : "workspaceReadOnly",
  );
}

/** Said where a file's words are shown that cannot be written from here; nothing where they can. */
function ReadOnlyNote(props: { file: WorkspaceFileView }): JSX.Element {
  return (
    <If when={!props.file.edit}>
      <Label variant="small" tone="muted" style={{ padding: space[8] }}>
        {readOnlyReason(props.file)}
      </Label>
    </If>
  );
}

/** Above a file's words in the preview: the way in to edit it, or why there is none. */
function PreviewHead(props: {
  file: WorkspaceFileView;
  onEdit?: () => void;
  navigation: ReturnType<typeof createCodeNavigation>;
}): JSX.Element {
  return (
    <View style={{ ...row, alignItems: "center", paddingHorizontal: space[8] }}>
      <If when={props.navigation.enabled()}>
        <CodeActions navigation={props.navigation} />
      </If>
      <View style={{ flex: 1, minWidth: 0 }}>
        <If
          when={props.file.edit && props.onEdit}
          else={<ReadOnlyNote file={props.file} />}
        >
          <View
            style={{
              ...row,
              justifyContent: "flex-end",
              paddingHorizontal: space[8],
            }}
          >
            <Button
              label={uiText("edit")}
              icon="pencil"
              tone="plain"
              size={control.md}
              onPress={() => props.onEdit?.()}
            />
          </View>
        </If>
      </View>
    </View>
  );
}

/** Under the last of a file's words that go on past what the host sends: that there is more
 * of it, where a reader who read to the end lands. */
function MoreOfFile(): JSX.Element {
  return (
    <Label
      variant="caption"
      tone="muted"
      style={{ padding: space[8], flexShrink: 0 }}
    >
      {uiText("workspaceFileTooBig")}
    </Label>
  );
}

interface EditorProps {
  state: EditorState;
  /** When false (a hidden center tab), keyboard save shortcuts yield to the visible tab. */
  active?: (() => boolean) | undefined;
}

/** A new jump can reuse the cached file. Starting to edit keeps the same visit and scroll position. */
export function WorkspaceEditor(props: EditorProps): JSX.Element {
  function openVisit(): { key: number; file: WorkspaceFileView }[] {
    const file = props.state.file();
    return file ? [{ key: props.state.visit(), file }] : [];
  }
  return (
    <Each of={openVisit()} key={(entry) => entry.key}>
      {(visit) => (
        <FileEditor
          state={props.state}
          active={props.active}
          file={() => visit().file}
        />
      )}
    </Each>
  );
}

/** Text, picture or read-only explanation for one mounted visit. */
function FileEditor(
  props: EditorProps & { file: () => WorkspaceFileView },
): JSX.Element {
  const { state, file } = props;
  const navigation = createCodeNavigation(state, props.active);
  const layout = Screen();
  const confirm = signal(false);
  const comparing = signal(false);
  const path = (): string => file().path;
  /** The panel's editor: the file can be written, and the reader is writing it. */
  const editing = (): boolean =>
    state.opened()?.mode === "edit" && Boolean(file().edit);
  /** A picture opens as itself. Any other file on its words, a deleted or a binary one on why it
   * has none to show. */
  const picture = (): WorkspaceImage | undefined =>
    !editing() && file().kind === "binary" ? file().image : undefined;
  const cited = (): number => state.opened()?.line ?? 0;
  keymap.bind(
    shortcuts.save,
    () => {
      if (props.active && !props.active()) {
        return;
      }
      void state.save();
    },
    { when: "always" },
  );
  return (
    <>
      <If when={picture()}>
        {(image) => <ImagePreview path={path()} image={image()} />}
      </If>
      <If when={!picture()}>
        <If
          when={editing()}
          else={
            <PreviewHead
              file={file()}
              onEdit={state.startEditing}
              navigation={navigation}
            />
          }
        >
          <View
            style={{
              ...row,
              gap: space[4],
              paddingHorizontal: space[8],
              paddingBottom: space[4],
              flexShrink: 0,
            }}
          >
            <If when={navigation.enabled()}>
              <CodeActions navigation={navigation} />
            </If>
            <Label
              variant="caption"
              lines={1}
              tone={state.dirty() ? "warning" : "muted"}
              style={{ flex: 1 }}
            >
              {state.dirty() ? uiText("workspaceDirty") : "UTF-8"}
            </Label>
            <If when={opensOnDiff(state.activeStatus(), path())}>
              <Button
                label={uiText("workspaceReview")}
                tone="ghost"
                size={control.md}
                onPress={() =>
                  void state.showDiff(path(), state.opened()?.from ?? null)
                }
              />
            </If>
            <Button
              label={uiText("workspaceReload")}
              tone="ghost"
              size={control.md}
              disabled={state.saving()}
              onPress={() => {
                if (state.dirty()) {
                  confirm.set(true);
                } else {
                  void state.reload();
                }
              }}
            />
            <Button
              label={uiText("save")}
              size={control.md}
              tone="primary"
              shortcut={layout() === "phone" ? undefined : shortcuts.save}
              busy={state.saving()}
              disabled={!state.dirty()}
              onPress={() => void state.save()}
            />
          </View>
          <If when={state.issue()}>
            <FailureLine
              text={`${uiText("workspaceKept")} ${
                typeof state.issue() === "string"
                  ? String(state.issue())
                  : workspaceProblem(state.issue())
              }`}
            />
            <If when={state.disk()}>
              {(disk) => (
                <>
                  <Button
                    label={uiText(
                      comparing() ? "workspaceHideDisk" : "workspaceCompare",
                    )}
                    tone="plain"
                    size={control.md}
                    onPress={() => {
                      comparing.set(!comparing());
                    }}
                  />
                  <If when={comparing()}>
                    <View style={{ ...grow, minHeight: 0 }}>
                      <Label variant="caption" tone="muted">
                        {uiText("workspaceDisk")}
                      </Label>
                      <ReadOnlyNote file={disk()} />
                      <If when={disk().kind === "text"}>
                        <WorkspaceCode
                          file={disk()}
                          editable={false}
                          value={() => content(disk())}
                          testID="workspace-disk"
                        />
                        <If when={disk().truncated}>
                          <MoreOfFile />
                        </If>
                      </If>
                      <Label variant="caption" tone="warning">
                        {uiText("workspaceDirty")}
                      </Label>
                    </View>
                  </If>
                </>
              )}
            </If>
          </If>
        </If>
        <If when={file().kind === "text"}>
          <If when={navigation.enabled() && navigation.search.visible()}>
            <CodeResults navigation={navigation} />
          </If>
          <WorkspaceCode
            file={file()}
            editable={editing() && !state.saving()}
            value={state.text}
            onChange={state.update}
            label={editing() ? uiText("workspaceEditor") : undefined}
            testID="workspace-file"
            state={state}
            position={state.position}
            active={props.active}
            onCaret={navigation.track}
            onEditorFocus={navigation.onFocus}
            onDefinition={
              navigation.enabled() ? navigation.definition : undefined
            }
            line={state.opened()?.line}
            autoFocus={editing() && cited() > 1}
          />
          <If when={file().truncated}>
            <MoreOfFile />
          </If>
        </If>
        <If when={confirm()}>
          <ConfirmDialog
            phone={layout() === "phone"}
            title={uiText("workspaceDiscard")}
            tone="danger"
            confirmLabel={uiText("workspaceReload")}
            onClose={() => {
              confirm.set(false);
            }}
            onConfirm={() => {
              confirm.set(false);
              void state.reload();
            }}
          />
        </If>
      </If>
    </>
  );
}
