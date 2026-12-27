import type {
  SkillProbeView,
  SkillView,
  SkillCandidateView,
} from "@yuki/client-contracts";
import { type TextStyle, signal, View, windowSize, type JSX } from "nsh";

import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  Button,
  CheckControl,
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
  control,
  icon,
  space,
  weight,
} from "../../../ui";
import {
  FolderBrowser,
  FolderIconButton,
} from "../../projects/add/folder-browser";
import { LibraryOnline } from "../library/controller";
import { Failure, skillFailure, type SkillFailure } from "./failure";

/** Up to this many new skills are all chosen when they are found. */
const ALL_CHOSEN = 3;

/**
 * Add skills to the library from wherever they are: one box takes a folder on this computer
 * (typed, or walked to with the folder browser), `owner/repo`, or any address a repository is
 * fetched from. What is found there is listed to be chosen from, each with what it says of
 * itself; where three or fewer are new, all are chosen. Those the library already has are said
 * so and left out (docs/DESIGN.md §17).
 */
export function AddSkillDialog(props: {
  machineId?: string | undefined;
  phone: boolean;
  /** The skill to open once it is added, when one was. */
  onAdded: (skills: SkillView[]) => void;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const online = LibraryOnline();
  const c = colors();
  const type = textFaces();
  const fonts = Fonts();
  const where = signal("");
  const looking = signal(false);
  const found = signal<SkillProbeView | undefined>();
  const chosen = signal<string[]>([]);
  const adding = signal(false);
  const failure = signal<SkillFailure | undefined>();
  /** The folder browser stands in for the form while a folder is walked to. */
  const browsing = signal(false);
  const formHeight = (): number =>
    Math.min(dialogWidth.lg, windowSize().height - space[64] * 2);
  /** A path or an address is machine text: the field takes the monospace face. */
  const field = (): TextStyle => ({
    fontFamily: monoFontFamily(fonts()),
    ...textStyle(type("small")),
    height: props.phone ? control.touch : space[32],
    paddingHorizontal: space[12],
    borderColor: c().strong,
  });
  const candidates = (): SkillCandidateView[] => found()?.candidates ?? [];
  const fresh = (): SkillCandidateView[] =>
    candidates().filter((one) => !one.inLibrary);
  const busy = (): boolean => looking() || adding();

  async function look(): Promise<void> {
    const text = where().trim();
    if (!online() || text === "" || busy()) {
      return;
    }
    looking.set(true);
    failure.set(undefined);
    try {
      const result = await host.call("skills", "probe", { where: text });
      const keys = result.candidates
        .filter((one) => !one.inLibrary)
        .map((one) => one.key);
      found.set(result);
      chosen.set(keys.length <= ALL_CHOSEN ? keys : []);
    } catch (problem) {
      failure.set(skillFailure(problem));
    } finally {
      looking.set(false);
    }
  }

  async function add(): Promise<void> {
    const probe = found();
    if (!online() || busy() || probe === undefined || chosen().length === 0) {
      return;
    }
    adding.set(true);
    failure.set(undefined);
    try {
      const result = await host.call("skills", "install", {
        from: probe.from,
        keys: chosen(),
      });
      if (result.skills.length === 0) {
        failure.set({
          text: result.failed.map((one) => one.why).join("; "),
        });
      } else {
        props.onAdded(result.skills);
      }
    } catch (problem) {
      failure.set(skillFailure(problem));
    } finally {
      adding.set(false);
    }
  }

  const toggle = (key: string, on: boolean): void => {
    chosen.set(on ? [...chosen(), key] : chosen().filter((one) => one !== key));
  };
  const actions = (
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
        disabled={busy()}
        onPress={props.onClose}
      />
      <Button
        label={
          chosen().length > 1
            ? uiText("libraryAddCount", { count: chosen().length })
            : uiText("libraryAdd")
        }
        tone="primary"
        busy={adding()}
        disabled={!online() || chosen().length === 0}
        onPress={() => void add()}
      />
    </View>
  );
  const form = (): JSX.Element => (
    <>
      <SmoothScroll
        style={props.phone ? grow : { maxHeight: formHeight() }}
        scrollbar={false}
      >
        <View style={{ gap: space[12], padding: space[16] }}>
          <View style={{ ...row, gap: space[8], alignItems: "center" }}>
            <Field
              label={uiText("libraryWhereField")}
              placeholder={uiText("libraryWherePlaceholder")}
              value={where()}
              autoFocus={!props.phone}
              onChange={(value) => {
                where.set(value);
                failure.set(undefined);
              }}
              onSubmit={() => void look()}
              style={{ ...field(), flex: 1, minWidth: 0 }}
            />
            <If when={online() && host.can("places.list")}>
              <FolderIconButton
                icon="folder"
                label={uiText("apChooseFolder")}
                size={props.phone ? space[48] : space[32]}
                onPress={() => {
                  browsing.set(true);
                }}
              />
            </If>
            <Button
              label={uiText("libraryFind")}
              tone="primary"
              busy={looking()}
              disabled={!online() || where().trim() === "" || adding()}
              onPress={() => void look()}
            />
          </View>
          <If when={!online()}>
            <Label variant="small" tone="muted">
              {uiText("reviewOffline")}
            </Label>
          </If>
          <If when={failure()}>{(why) => <Failure failure={why()} />}</If>
          <If when={found()}>
            {(probe) => (
              <View style={{ gap: space[8] }}>
                <Label variant="small" tone="muted">
                  {uiText("libraryFoundIn", {
                    count: probe().candidates.length,
                    where: shortWhere(probe().from),
                  })}
                </Label>
                <Each of={probe().candidates} key={(one) => one.key}>
                  {(one) => (
                    <CheckControl
                      label={one().name}
                      checked={chosen().includes(one().key)}
                      disabled={one().inLibrary || adding()}
                      size={icon.md}
                      style={{ minHeight: space[32], gap: space[8] }}
                      onChange={(on) => {
                        toggle(one().key, on);
                      }}
                    >
                      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                        <Label
                          mono
                          weight={weight.medium}
                          tone={one().inLibrary ? "muted" : "ink"}
                          lines={1}
                        >
                          {one().name}
                        </Label>
                        <If when={one().inLibrary}>
                          <Label variant="small" tone="muted" lines={1}>
                            {uiText("libraryAlreadyIn")}
                          </Label>
                        </If>
                        <If when={one().description !== ""}>
                          <Label variant="small" tone="mutedInk" lines={2}>
                            {one().description}
                          </Label>
                        </If>
                        <If when={one().key !== ""}>
                          <Label variant="caption" tone="muted" mono lines={1}>
                            {one().key}
                          </Label>
                        </If>
                      </View>
                    </CheckControl>
                  )}
                </Each>
              </View>
            )}
          </If>
        </View>
      </SmoothScroll>
      {actions}
    </>
  );
  return (
    <Modal
      title={uiText("libraryAdd")}
      phone={props.phone}
      phonePage={props.phone}
      overPhoneNavigation
      dismissible={!busy()}
      onClose={props.onClose}
    >
      <If when={browsing()} else={form()}>
        <FolderBrowser
          machineId={props.machineId}
          phone={props.phone}
          start={where().trim() === "" ? undefined : where().trim()}
          confirmLabel={uiText("apChooseFolder")}
          chosenNote={(folder) =>
            uiText("libraryChosenNote", { path: folder.display })
          }
          fileNote={uiText("libraryBrowserFile")}
          onPick={(folder) => {
            where.set(folder.path);
            browsing.set(false);
          }}
          onCancel={() => {
            browsing.set(false);
          }}
        />
      </If>
    </Modal>
  );
}

/** Where the skills were found, shortly: the folder, or the repository's `owner/repo`. */
function shortWhere(from: SkillProbeView["from"]): string {
  return from.kind === "folder"
    ? from.path
    : from.url
        .replace(/[?#].*$/u, "")
        .replace(/\.git$/iu, "")
        .split("/")
        .slice(-2)
        .join("/") || from.url;
}
