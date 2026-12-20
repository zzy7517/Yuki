import {
  workspaceImageSource,
  type WorkspaceFileView,
  type WorkspaceImage,
} from "@eta/client-contracts";
import { Lightbox } from "../../components/picture-viewer";
import { cleanup, Image, keymap, signal, View } from "nsh";
import {
  Button,
  Fonts,
  grow,
  Label,
  monoFontFamily,
  row,
  Screen,
} from "../../components";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { ConfirmDialog, Field } from "../../ui";
import { type FileViewState, WorkspaceFile } from "./workspace-diff";
import { FailureLine } from "./workspace-failure";
import { opensOnDiff, workspaceProblem } from "./workspace-policy";
import type { WorkspaceState } from "./workspace-state";

export type EditorState = FileViewState &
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
  >;

function ImagePreview(props: { path: string; image: WorkspaceImage }) {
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
        <Label tone="muted" variant="small" style={{ padding: space[8] }}>
          {uiText("pictureFailed")}
        </Label>
      }
    >
      <View
        role="button"
        testID="workspace-image"
        accessibilityLabel={uiText("openPictureNamed", { name: props.path })}
        style={{ ...grow, margin: space[8], cursor: "zoom-in" }}
        onPress={() => index.set(0)}
      >
        <Image
          src={src}
          fadeDuration={0}
          style={{ ...grow, objectFit: "contain" }}
          onError={() => failed.set(true)}
        />
      </View>
      <Lightbox pictures={() => pictures} index={index} onIndex={index.set} />
    </If>
  );
}

function Preview(props: {
  file: WorkspaceFileView;
  state?: FileViewState;
  onEdit?: () => void;
}) {
  return (
    <>
      <If
        when={props.file.edit && props.onEdit}
        else={
          <Label variant="small" tone="muted" style={{ padding: space[8] }}>
            {uiText(
              props.file.kind === "missing"
                ? "workspaceDeleted"
                : props.file.kind === "binary"
                  ? "workspaceFileBinary"
                  : props.file.truncated
                    ? "workspaceFileTooBig"
                    : "workspaceReadOnly",
            )}
          </Label>
        }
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
      <If when={props.file.kind === "text"}>
        <WorkspaceFile file={props.file} state={props.state} />
      </If>
    </>
  );
}

export function WorkspaceEditor(props: { state: EditorState }) {
  const { state } = props;
  const fonts = Fonts();
  const layout = Screen();
  const confirm = signal(false);
  const comparing = signal(false);
  const path = () => state.file()!.path;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // The line this editor was opened on, once it has taken the reader there: a file of 8000
  // lines is split and walked once, not on every render of every keystroke.
  let taken = "";
  cleanup(() => clearTimeout(timer));
  keymap.bind("mod+s", () => void state.save(), { when: "always" });
  return (
    <If
      when={state.file()?.edit && state.opened()?.mode === "edit"}
      else={
        <If
          when={
            state.file()?.kind === "binary" ? state.file()?.image : undefined
          }
          else={
            <Preview
              file={state.file()!}
              state={state}
              onEdit={state.startEditing}
            />
          }
        >
          {(image) => <ImagePreview path={path()} image={image()} />}
        </If>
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
        <Label
          variant="caption"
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
          onPress={() =>
            state.dirty() ? confirm.set(true) : void state.reload()
          }
        />
        <Button
          label={uiText("save")}
          size={control.md}
          tone="primary"
          busy={state.saving()}
          disabled={!state.dirty()}
          onPress={() => void state.save()}
        />
      </View>
      <If when={state.issue()}>
        <FailureLine
          text={
            uiText("workspaceKept") +
            " " +
            (typeof state.issue() === "string"
              ? String(state.issue())
              : workspaceProblem(state.issue()))
          }
        />
        <If when={state.disk()}>
          <Button
            label={uiText(
              comparing() ? "workspaceHideDisk" : "workspaceCompare",
            )}
            tone="plain"
            size={control.md}
            onPress={() => comparing.set(!comparing())}
          />
          <If when={comparing()}>
            <View style={{ ...grow, minHeight: 0 }}>
              <Label variant="caption" tone="muted">
                {uiText("workspaceDisk")}
              </Label>
              <If
                when={state.disk()?.edit}
                else={<Preview file={state.disk()!} />}
              >
                <WorkspaceFile file={state.disk()!} />
              </If>
              <Label variant="caption" tone="warning">
                {uiText("workspaceDirty")}
              </Label>
            </View>
          </If>
        </If>
      </If>
      <Field
        label={uiText("workspaceEditor")}
        value={state.text()}
        multiline
        readonly={state.saving()}
        onChange={(value) => {
          clearTimeout(timer);
          state.update(value);
        }}
        style={{ flex: 1, minHeight: 0, fontFamily: monoFontFamily(fonts()) }}
        inputRef={(node) => {
          const at = state.opened()?.line ?? 1;
          const token = `${path()}#${at}#${state.file()?.edit?.version ?? ""}`;
          if (at <= 1 || taken === token) return;
          taken = token;
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (state.dirty()) return;
            const lines = state.text().split("\n");
            const index = Math.min(at, lines.length) - 1;
            let start = 0;
            for (let line = 0; line < index; line++)
              start += (lines[line]?.length ?? 0) + 1;
            node.focus();
            node.setSelection(start, start);
          }, 50);
        }}
      />
      <If when={confirm()}>
        <ConfirmDialog
          phone={layout() === "phone"}
          title={uiText("workspaceDiscard")}
          tone="danger"
          confirmLabel={uiText("workspaceReload")}
          onClose={() => confirm.set(false)}
          onConfirm={() => {
            confirm.set(false);
            void state.reload();
          }}
        />
      </If>
    </If>
  );
}
