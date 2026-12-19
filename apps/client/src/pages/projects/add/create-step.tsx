import type {
  PlaceCapabilities,
  ProjectResults,
  PlacesResults,
  RecentPlace,
} from "@eta/client-contracts";
import type { JSX } from "nsh";
import type { Layout } from "../../../components";
import { cleanup, effect, signal, untracked, View } from "nsh";
import {
  Button,
  colors,
  Field,
  grow,
  Label,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
} from "../../../components";
import { shownWhile } from "../../../components/pending";
import { control, space } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { follow, useHost } from "../../../services/host";
import { rememberLeader } from "../../../services/leader";
import {
  Callout,
  createFieldValidation,
  Disclosure,
  FormField,
} from "../../../ui";
import { projectFailure, type ProjectFailure } from "../project-failure";
import { toastAdded } from "./added";
import { FolderBrowser, IconIconButton } from "./folder-browser";

/** Two paths joined as one, for the machine to normalize. */
const joined = (parent: string, name: string): string =>
  `${parent.trim().replace(/\/+$/, "")}/${name.trim().replace(/^\/+/, "")}`;
/** How long a typed parent waits to be asked of the machine. */
const resolveDebounce = 300;
/** What a machine is taken to have when it could not be asked: a git, as most have; the host says otherwise when it creates. */
const unsaid: PlaceCapabilities = {
  flavor: "posix",
  home: "",
  git: true,
  gh: "missing",
  mkdir: true,
  cloneParent: { path: "", display: "" },
};

/**
 * Make a new project (after orca's `AddRepoCreateStep`): its name first, and under a fold the
 * folder it goes into, which a host reached with ssh starts open and typed, with a preview of
 * where it will be. Git is asked of the machine: without it nothing can be made, and that is
 * said before the button is. What the host refuses is said in its own words for each way.
 */
export function CreateStep(props: {
  layout: Layout;
  machineId: string | undefined;
  hostName: string | undefined;
  hasBack: boolean;
  onBack: () => void;
  onCreated: (id: string) => void;
  /** Hears whether the folder browser stands in for the form, which is taller. */
  onPicking?: (picking: boolean) => void;
  /** Drawn above the form: what the project is made with (its Leader). */
  leading?: JSX.Element;
  /** False while the form may be filled but not made (the project's Leader is not picked). */
  ready?: boolean;
  /** The project's Leader, as the dialog chose it. */
  leaderAgentId?: string | undefined;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const phone = (): boolean => props.layout === "phone";
  follow(() => "places");
  const name = signal("");
  const nameField = createFieldValidation(() =>
    name().trim() ? undefined : uiText("projectNameRequired"),
  );
  const parent = signal("");
  /** The fold over the location: closed on this computer, open on an SSH host (orca's). */
  const open = signal(props.hostName !== undefined);
  const capabilities = signal<PlaceCapabilities | undefined>(undefined);
  /** The parent as the machine reads it: undefined while asked, null when it is no folder there. */
  const resolved = signal<PlacesResults["resolve"] | null | undefined>(
    undefined,
  );
  const busy = signal(false);
  // Said to be creating only once it has lasted a moment (DESIGN §12).
  const shown = shownWhile(() => busy());
  const failure = signal<ProjectFailure | undefined>(undefined);
  const picking = signal(false);
  effect(() => {
    props.onPicking?.(picking());
  });

  // What the machine can do, and so where a new project goes by default; a host that does not
  // say keeps the place used last, and is not asked whether it has git.
  effect(() => {
    const machineId = props.machineId;
    if (!host.can("places.capabilities")) {
      const recent = host
        .list<RecentPlace>("places", "recent")
        .find((one) => one.machineId === machineId || machineId === undefined);
      if (recent?.parent && untracked(parent) === "") {
        parent.set(recent.parent.path);
      }
      return;
    }
    let current = true;
    cleanup(() => {
      current = false;
    });
    void host
      .call<PlacesResults["capabilities"]>("places", "capabilities", {
        machineId,
      })
      .then(
        (value) => {
          if (!current) {
            return;
          }
          capabilities.set(value);
          if (untracked(parent) === "") {
            parent.set(value.cloneParent.path);
          }
        },
        () => {
          if (current) {
            capabilities.set(unsaid);
          }
        },
      );
  });
  // The parent as typed, read by the machine once the typing rests: where it is for a person, and whether it is a folder at all.
  effect(() => {
    const typed = parent().trim();
    resolved.set(undefined);
    if (typed === "" || !host.can("places.resolve")) {
      return;
    }
    let current = true;
    cleanup(() => {
      current = false;
    });
    const timer = setTimeout(() => {
      void host
        .call<PlacesResults["resolve"]>("places", "resolve", {
          machineId: props.machineId,
          path: typed,
        })
        .then(
          (value) => {
            if (current) {
              resolved.set(value.exists && value.directory ? value : null);
            }
          },
          () => {
            if (current) {
              resolved.set(null);
            }
          },
        );
    }, resolveDebounce);
    cleanup(() => clearTimeout(timer));
  });

  const gitKnown = (): boolean =>
    !host.can("places.capabilities") || capabilities() !== undefined;
  const hasGit = (): boolean =>
    !host.can("places.capabilities") || capabilities()?.git !== false;
  const parentOk = (): boolean => parent().trim() !== "" && resolved() !== null;
  const valid = (): boolean =>
    nameField.valid() &&
    parentOk() &&
    hasGit() &&
    resolved() !== undefined &&
    props.ready !== false;
  /** Where the project will be; while the parent typed is being read, as typed. */
  const target = () => {
    const typed = parent().trim();
    const base = resolved();
    const what = name().trim();
    if (typed === "") {
      return capabilities()?.cloneParent;
    }
    if (!base) {
      return { path: typed, display: typed };
    }
    return what === ""
      ? base
      : { path: joined(base.path, what), display: joined(base.display, what) };
  };
  const place = (): string =>
    parent().trim() === ""
      ? (target()?.display ?? uiText("apLocationNone"))
      : (target()?.display ?? "");
  /**
   * The line under the fold's head: what is known of git and of the place, or what is missing
   * (orca's four); where the project will be once it is named, and nothing before that.
   */
  const line = (): { text: string; tone: "muted" | "red" } | undefined => {
    if (!gitKnown()) {
      return { text: uiText("apCheckingGit"), tone: "muted" };
    }
    if (!hasGit()) {
      return { text: uiText("apGitRequired"), tone: "red" };
    }
    if (parent().trim() === "") {
      return { text: uiText("apParentFirst"), tone: "red" };
    }
    if (resolved() === null) {
      return {
        text: uiText("apNotDirectory", { path: parent().trim() }),
        tone: "red",
      };
    }
    if (name().trim() === "") {
      return undefined;
    }
    return { text: target()?.display ?? "", tone: "muted" };
  };

  async function create(): Promise<void> {
    if (busy()) {
      return;
    }
    nameField.reveal();
    if (!valid()) {
      return;
    }
    busy.set(true);
    failure.set(undefined);
    try {
      const result = await host.call<ProjectResults["createFresh"]>(
        "projects",
        "createFresh",
        {
          parent: parent().trim(),
          name: name().trim(),
          machineId: props.machineId,
          ...(props.leaderAgentId
            ? { leaderAgentId: props.leaderAgentId }
            : {}),
        },
      );
      if (props.leaderAgentId) {
        rememberLeader(host, props.leaderAgentId);
      }
      toastAdded(result.project, result.existed, props.hostName !== undefined);
      props.onCreated(result.project.id);
    } catch (problem) {
      busy.set(false);
      failure.set(projectFailure(problem));
    }
  }

  const field = {
    height: phone() ? control.touch : control.lg,
    paddingHorizontal: space[12],
    ...textStyle(type("small")),
    borderColor: c().strong,
  };
  const browser = (): JSX.Element => (
    <FolderBrowser
      machineId={props.machineId}
      phone={phone()}
      start={parent() || undefined}
      confirmLabel={uiText("apChooseFolder")}
      onPick={(folder) => {
        parent.set(folder.path);
        picking.set(false);
      }}
      onCancel={() => picking.set(false)}
    />
  );
  const form = (): JSX.Element => (
    <>
      <SmoothScroll style={grow} scrollbar={false}>
        <View
          style={{
            paddingHorizontal: space[16],
            paddingTop: space[12],
            paddingBottom: space[12],
            gap: space[16],
          }}
        >
          {props.leading}
          <Label variant="small" tone="muted">
            {uiText("apCreateHint")}
          </Label>
          <FormField label={uiText("apName")} error={nameField.error()}>
            <Field
              label={uiText("apName")}
              placeholder={uiText("apNamePlaceholder")}
              value={name()}
              autoFocus
              invalid={!!nameField.error()}
              onBlur={nameField.reveal}
              onChange={(text) => {
                name.set(text);
                failure.set(undefined);
              }}
              onSubmit={() => void create()}
              style={{
                ...field,
                height: phone() ? control.touch : space[40] + space[8],
              }}
            />
          </FormField>
          <View>
            <Disclosure.Root open={open} onOpenChange={open.set}>
              <Disclosure.Trigger
                label={uiText("apLocation")}
                style={{ paddingVertical: space[12] }}
              >
                <Label variant="small" tone="muted" lines={1} style={grow}>
                  {uiText("apGitRepositoryIn", { place: place() })}
                </Label>
              </Disclosure.Trigger>
              <Disclosure.Content>
                <View
                  style={{
                    paddingTop: space[4],
                    paddingBottom: space[12],
                    gap: space[8],
                  }}
                >
                  <View style={{ gap: space[4] }}>
                    <Label variant="caption">{uiText("apLocation")}</Label>
                    <View
                      style={{ ...row, gap: space[8], alignItems: "center" }}
                    >
                      <Field
                        label={uiText("apLocation")}
                        placeholder={
                          props.hostName
                            ? uiText("apParentPlaceholderHost")
                            : uiText("apParentPlaceholder")
                        }
                        value={parent()}
                        onChange={parent.set}
                        onSubmit={() => void create()}
                        style={{ ...field, flex: 1, minWidth: 0 }}
                      />
                      <View
                        style={{
                          height: phone() ? control.touch : control.lg,
                          width: phone() ? control.touch : control.lg,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <IconIconButton
                          icon="folder"
                          label={uiText("apChooseFolder")}
                          onPress={() => picking.set(true)}
                        />
                      </View>
                    </View>
                  </View>
                  <If when={line()}>
                    {(said) => (
                      <Label
                        variant="caption"
                        tone={said().tone}
                        mono={said().tone === "muted"}
                        lines={1}
                      >
                        {said().text}
                      </Label>
                    )}
                  </If>
                </View>
              </Disclosure.Content>
            </Disclosure.Root>
            {/* While the fold is closed, what is missing is said under its head; where the project will be, its head says. */}
            <If when={open() || line()?.tone !== "red" ? undefined : line()}>
              {(said) => (
                <View
                  style={{
                    borderTopWidth: 1,
                    borderColor: c().border,
                    paddingHorizontal: space[12],
                    paddingVertical: space[8],
                  }}
                >
                  <Label
                    variant="small"
                    tone={said().tone}
                    lines={2}
                    mono={said().tone === "muted"}
                  >
                    {said().text}
                  </Label>
                </View>
              )}
            </If>
          </View>
          <If when={failure()}>
            {(why) => (
              <Callout
                tone="danger"
                inline
                alert
                title={why().text}
                description={why().detail}
              />
            )}
          </If>
        </View>
      </SmoothScroll>
      <View
        style={{
          paddingHorizontal: space[16],
          paddingBottom: space[16],
        }}
      >
        <View style={{ ...row, gap: space[8], alignItems: "center" }}>
          <If when={props.hasBack}>
            <Button
              label={uiText("back")}
              tone="ghost"
              size={phone() ? control.touch : control.sm}
              disabled={busy()}
              onPress={props.onBack}
            />
          </If>
          <Button
            label={uiText(shown() ? "apCreating" : "apCreateButton")}
            tone="primary"
            size={phone() ? control.touch : control.md}
            expanded
            busy={busy()}
            disabled={!valid()}
            onPress={() => void create()}
          />
        </View>
      </View>
    </>
  );
  return (
    <If when={picking()} else={form()}>
      {browser()}
    </If>
  );
}
