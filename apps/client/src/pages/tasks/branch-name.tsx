import {
  isTaskBranchSlug,
  type ProjectView,
  type TaskBoardSettings,
} from "@yuki/client-contracts";
import { type JSX, type Signal, signal, View } from "nsh";
import { Label, row } from "../../components";
import { space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { createFieldValidation, Field, FormField } from "../../ui";

/** Keep the editable part wider than a long prefix, even on a phone. */
const prefixMaxWidth = "40%";

/** The host chooses the workspace. Show naming only for known Git targets. */
export function gitTarget(
  project?: ProjectView,
  ids?: readonly string[],
): boolean {
  if (project?.mode === "git") {
    return true;
  }
  const directories = project?.directories;
  if (ids === undefined || ids.length === 0 || directories === undefined) {
    return project?.git === true;
  }
  return ids.every(
    (id) => directories.find((entry) => entry.id === id)?.git === true,
  );
}

type BranchName = ReturnType<typeof createFieldValidation> & {
  prefix: () => string;
  visible: () => boolean;
  value: Signal<string>;
  args: () => { branchSlug?: string };
};

export function createBranchName(
  enabled: () => boolean,
  suggestion = "",
): BranchName {
  const host = useHost();
  const prefix = (): string =>
    host.section<TaskBoardSettings>("tasks", "settings")?.branchPrefix ?? "";
  const visible = (): boolean => prefix() !== "" && enabled();
  const initial = isTaskBranchSlug(suggestion) ? suggestion : "";
  const value = signal(initial);
  const slug = (): string => value().trim();
  const validation = createFieldValidation(() =>
    visible() && slug() !== "" && !isTaskBranchSlug(slug())
      ? uiText("taskBranchInvalid")
      : undefined,
  );
  return {
    ...validation,
    prefix,
    visible,
    value,
    // Omitting the edit preserves an AI suggestion. An explicit empty edit clears it.
    args: () => (visible() && slug() !== initial ? { branchSlug: slug() } : {}),
  };
}

export function BranchNameField(props: { branch: BranchName }): JSX.Element {
  const branch = props.branch;
  return (
    <If when={branch.visible()}>
      <FormField
        label={uiText("taskBranchName")}
        hint={uiText("taskBranchHint")}
        error={branch.error()}
      >
        <View style={{ ...row, gap: space[8] }}>
          <Label
            mono
            tone="muted"
            lines={1}
            style={{ maxWidth: prefixMaxWidth }}
          >
            {`${branch.prefix()}/`}
          </Label>
          <Field
            label={uiText("taskBranchName")}
            placeholder={uiText("taskBranchAuto")}
            value={branch.value()}
            invalid={branch.error() !== undefined}
            onBlur={branch.reveal}
            onChange={(text) => {
              branch.value.set(text);
            }}
            style={{ flex: 1, minWidth: 0 }}
          />
        </View>
      </FormField>
    </If>
  );
}
