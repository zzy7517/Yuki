import {
  Button,
  colors,
  focusRing,
  Label,
  Modal,
  row,
  SmoothScroll,
  border,
  control,
  opacity,
  space,
  weight,
} from "../../ui";
import type {
  ProjectSkillView,
  ProjectView,
  SkillPlacementView,
  SkillRootsView,
  SkillView,
} from "@yuki/client-contracts";
import { signal, View, windowSize, type JSX } from "nsh";
import { RailSection } from "../../components";

import { uiText } from "../../i18n";
import { useFeatures } from "../../services/features";
import { follow, useHost } from "../../services/host";
import {
  Failure,
  skillFailure,
  type SkillFailure,
} from "../settings/skills/failure";
import {
  PlacementLine,
  type PlacementChoice,
} from "../settings/skills/placement";

/** How many rows the picker of the library shows before it scrolls, off a phone. */
const pickerHeight = 360;

/**
 * The skills a project is given, from the host's library, in its own folder: each with how its
 * placement stands, the user's choice where something else is in the way, and a quiet way to
 * take it away; one more is picked from the library. On a host without the library, or for a
 * project on another machine (its skills are given there), one line says so, and nothing can
 * be added.
 */
export function ProjectSkills(props: {
  project: ProjectView;
  phone: boolean;
  folded: boolean;
  onToggle: () => void;
}): JSX.Element {
  const host = useHost();
  const features = useFeatures();
  const project = (): ProjectView => props.project;
  /** The host has a library (`services/features`); only then is its target followed. */
  const supported = (): boolean => features.skills();
  follow(() => (supported() ? "skills" : undefined));
  /**
   * On another machine than the library's, which is where its skills can be given: a project's
   * skills are given on the machine it is on. Not known until the library's roots arrive.
   */
  const elsewhere = (): boolean => {
    const machine = host.section<SkillRootsView>("skills", "roots")?.machineId;
    return machine !== undefined && project().machineId !== machine;
  };
  /** The library's state has arrived, or the host said it has none to send. */
  const loaded = (): boolean => {
    const state = host.state();
    return state.targets.skills !== undefined || state.missing.skills === true;
  };
  const given = (): ProjectSkillView[] =>
    host.section<Record<string, ProjectSkillView[]>>("skills", "projects")?.[
      project().id
    ] ?? [];
  const library = (): SkillView[] => host.list<SkillView>("skills");
  const picking = signal(false);
  const at = signal(false);
  const failure = signal<SkillFailure | undefined>();
  /** Does what was asked, saying why under the list; false when it did not go through. */
  async function attempt(work: () => Promise<unknown>): Promise<boolean> {
    if (at()) {
      return false;
    }
    at.set(true);
    failure.set(undefined);
    try {
      await work();
      return true;
    } catch (problem) {
      failure.set(skillFailure(problem));
      return false;
    } finally {
      at.set(false);
    }
  }
  const remove = async (id: string): Promise<boolean> => {
    const removed = await attempt(async () => {
      await host.call("skills", "removeFromProject", {
        projectId: project().id,
        id,
      });
    });
    return removed;
  };
  const resolve = async (
    id: string,
    where: string,
    choice: PlacementChoice,
  ): Promise<boolean> => {
    const resolved = await attempt(async () => {
      await host.call("skills", "resolve", { id, where, choice });
    });
    return resolved;
  };
  return (
    <RailSection
      label={uiText("skillsTab")}
      folded={props.folded}
      onToggle={props.onToggle}
    >
      <View style={{ gap: space[8], paddingTop: space[4] }}>
        <If when={!supported()}>
          <Label variant="small" tone="muted">
            {uiText("libraryProjectNoLibrary")}
          </Label>
        </If>
        <If when={supported() && elsewhere()}>
          <Label variant="small" tone="muted">
            {uiText("libraryProjectRemote")}
          </Label>
        </If>
        <If when={supported() && !elsewhere()}>
          <If when={!loaded()}>
            <Label variant="small" tone="muted">
              {uiText("libraryLoading")}
            </Label>
          </If>
          <If when={loaded() && given().length === 0}>
            <Label variant="small" tone="muted">
              {uiText("libraryProjectEmpty")}
            </Label>
          </If>
          <Each of={given()} key={(one) => one.skillId}>
            {(one) => (
              <ProjectSkillRow
                name={
                  library().find((skill) => skill.id === one().skillId)?.name ??
                  one().skillId
                }
                placements={one().placements}
                busy={at()}
                onRemove={() => void remove(one().skillId)}
                onResolve={(where, choice) =>
                  void resolve(one().skillId, where, choice)
                }
              />
            )}
          </Each>
          <If when={failure()}>{(why) => <Failure failure={why()} />}</If>
          <View>
            <Button
              label={uiText("libraryAdd")}
              icon="plus"
              size={control.sm}
              disabled={at()}
              onPress={() => {
                failure.set(undefined);
                picking.set(true);
              }}
            />
          </View>
        </If>
      </View>
      <If when={picking()}>
        <ProjectSkillPicker
          project={project()}
          phone={props.phone}
          library={library()}
          given={given().map((one) => one.skillId)}
          busy={at()}
          failure={failure()}
          onPick={(id) =>
            void attempt(() =>
              host.call("skills", "addToProject", {
                projectId: project().id,
                id,
              }),
            ).then((done) => {
              if (done) {
                picking.set(false);
              }
            })
          }
          onClose={() => {
            picking.set(false);
          }}
        />
      </If>
    </RailSection>
  );
}

/** One skill the project is given: its name and a quiet way to take it away, and under it how it stands in the project's folder. */
function ProjectSkillRow(props: {
  name: string;
  placements: SkillPlacementView[];
  busy: boolean;
  onRemove: () => void;
  onResolve: (where: string, choice: PlacementChoice) => void;
}): JSX.Element {
  return (
    <View style={{ gap: space[8] }}>
      <View style={{ ...row, gap: space[8], alignItems: "center" }}>
        <Label
          mono
          variant="small"
          weight={weight.medium}
          lines={1}
          style={{ flex: 1 }}
        >
          {props.name}
        </Label>
        <Button
          label={uiText("remove2")}
          accessibilityLabel={uiText("libraryRemoveFromProject", {
            name: props.name,
          })}
          tone="ghost"
          size={control.sm}
          labelTone="muted"
          hoverTone="ink"
          disabled={props.busy}
          onPress={props.onRemove}
        />
      </View>
      <Each of={props.placements} key={(one) => one.where}>
        {(one) => (
          <PlacementLine
            placement={one()}
            narrow
            brief
            busy={props.busy}
            onResolve={(choice) => {
              props.onResolve(one().where, choice);
            }}
          />
        )}
      </Each>
    </View>
  );
}

/** The library's skills this project is not given yet; one is picked by a press. */
function ProjectSkillPicker(props: {
  project: ProjectView;
  phone: boolean;
  library: SkillView[];
  given: string[];
  busy: boolean;
  /** Why the last pick was refused, said in the picker, which covers the list under it. */
  failure: SkillFailure | undefined;
  onPick: (id: string) => void;
  onClose: () => void;
}): JSX.Element {
  const c = colors();
  const candidates = (): SkillView[] =>
    props.library.filter((one) => !props.given.includes(one.id));
  return (
    <Modal
      title={uiText("libraryProjectPickTitle", {
        project: props.project.name,
      })}
      phone={props.phone}
      sheet={props.phone}
      plainSheetHeader={props.phone}
      overPhoneNavigation
      onClose={props.onClose}
    >
      <SmoothScroll
        style={{
          maxHeight: Math.min(
            pickerHeight,
            windowSize().height - space[64] * 2,
          ),
        }}
        scrollbar={false}
      >
        <If when={candidates().length === 0}>
          <View style={{ padding: space[16] }}>
            <Label variant="small" tone="muted">
              {uiText(
                props.library.length === 0
                  ? "libraryProjectPickNone"
                  : "libraryProjectPickEmpty",
              )}
            </Label>
          </View>
        </If>
        <If when={props.failure}>
          {(why) => (
            <View style={{ padding: space[16] }}>
              <Failure failure={why()} />
            </View>
          )}
        </If>
        <Each of={candidates()} key={(one) => one.id}>
          {(one, index) => (
            <View
              role="button"
              accessibilityLabel={one().name}
              onPress={() => {
                props.onPick(one().id);
              }}
              hoverStyle={{ backgroundColor: c().selected }}
              focusVisibleStyle={focusRing(c(), "inset")}
              style={{
                gap: space[2],
                justifyContent: "center",
                minHeight: props.phone ? control.touch : undefined,
                paddingHorizontal: space[16],
                paddingVertical: space[8],
                borderTopWidth: index() === 0 ? 0 : border.hair,
                borderColor: c().border,
                cursor: "pointer",
                opacity: props.busy ? opacity.disabled : 1,
              }}
            >
              <Label mono weight={weight.medium} lines={1}>
                {one().name}
              </Label>
              <If when={one().description}>
                <Label variant="small" tone="muted" lines={2}>
                  {one().description}
                </Label>
              </If>
            </View>
          )}
        </Each>
      </SmoothScroll>
    </Modal>
  );
}
