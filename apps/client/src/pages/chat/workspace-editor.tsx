import type { WorkspaceFileView } from "@eta/client-contracts";
import { cleanup, keymap, signal, View } from "nsh";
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
import { WorkspaceFile } from "./workspace-diff";
import { FailureLine } from "./workspace-failure";
import { opensOnDiff, workspaceProblem } from "./workspace-policy";
import type { WorkspaceState } from "./workspace-state";

function Preview(props: { file: WorkspaceFileView }) {
  return (
    <>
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
      <If when={props.file.kind === "text"}>
        <WorkspaceFile file={props.file} />
      </If>
    </>
  );
}

export function WorkspaceEditor(props: { state: WorkspaceState }) {
  const { state } = props;
  const fonts = Fonts();
  const layout = Screen();
  const confirm = signal(false);
  const comparing = signal(false);
  const path = (): string => state.file()!.path;
  let timer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => clearTimeout(timer));
  keymap.bind("mod+s", () => void state.save(), { when: "always" });
  return (
    <If when={state.file()?.edit} else={<Preview file={state.file()!} />}>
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
          if (state.line() <= 1) {
            return;
          }
          timer = setTimeout(() => {
            const lines = state.text().split("\n");
            const index = Math.min(state.line(), lines.length) - 1;
            const start = lines
              .slice(0, index)
              .reduce((n, s) => n + s.length + 1, 0);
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
