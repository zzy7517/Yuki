import type { SkillView } from "@yuki/client-contracts";
import type { JSX } from "nsh";
import { signal, View } from "nsh";
import { colors, row } from "../../../components";
import { space } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { Button, Field, FormField, Label, Modal } from "../../../ui";
import { LibraryOnline } from "../library/controller";
import { Failure, skillFailure, type SkillFailure } from "./failure";

/**
 * A new skill of the library's own: a name (which is its folder's name) and one line of what it
 * is for. The folder and its `SKILL.md` are made with that much; the rest is written in the
 * editor it opens in (docs/DESIGN.md §17).
 */
export function NewSkillDialog(props: {
  onMade: (skill: SkillView) => void;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const online = LibraryOnline();
  const c = colors();
  const name = signal("");
  const description = signal("");
  const making = signal(false);
  const failure = signal<SkillFailure | undefined>(undefined);

  async function make(): Promise<void> {
    if (!online() || making() || name().trim() === "") return;
    making.set(true);
    failure.set(undefined);
    try {
      const result = await host.call("skills", "create", {
        name: name().trim(),
        ...(description().trim() === ""
          ? {}
          : { description: description().trim() }),
      });
      props.onMade(result.skill);
    } catch (problem) {
      failure.set(skillFailure(problem));
    } finally {
      making.set(false);
    }
  }

  return (
    <Modal
      title={uiText("libraryNew")}
      phonePage={false}
      onClose={props.onClose}
      dismissible={!making()}
    >
      <View style={{ gap: space[12], padding: space[16] }}>
        <FormField label={uiText("libraryNewName")}>
          <Field
            label={uiText("libraryNewName")}
            placeholder={uiText("libraryNewPlaceholder")}
            value={name()}
            autoFocus
            onChange={(value) => {
              name.set(value);
              failure.set(undefined);
            }}
            onSubmit={() => void make()}
            style={{ borderColor: c().strong }}
          />
        </FormField>
        <FormField label={uiText("libraryNewDescription")}>
          <Field
            label={uiText("libraryNewDescription")}
            placeholder={uiText(
              host.can("agents.library")
                ? "libraryNewDescriptionPlaceholderRuntime"
                : "libraryNewDescriptionPlaceholder",
            )}
            value={description()}
            onChange={(value) => description.set(value)}
            onSubmit={() => void make()}
            style={{ borderColor: c().strong }}
          />
        </FormField>
        <Label variant="small" tone="muted">
          {uiText(online() ? "libraryNewHint" : "reviewOffline")}
        </Label>
        <If when={failure()}>{(why) => <Failure failure={why()} />}</If>
        <View
          style={{
            ...row,
            gap: space[8],
            justifyContent: "flex-end",
            paddingTop: space[4],
          }}
        >
          <Button
            label={uiText("cancel")}
            disabled={making()}
            onPress={props.onClose}
          />
          <Button
            label={uiText("libraryMake")}
            tone="primary"
            busy={making()}
            disabled={!online() || name().trim() === ""}
            onPress={() => void make()}
          />
        </View>
      </View>
    </Modal>
  );
}
