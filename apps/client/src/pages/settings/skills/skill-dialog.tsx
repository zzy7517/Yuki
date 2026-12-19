import { assignedTo, withoutTarget } from "../library/agent-chips";
import type {
  ProjectView,
  SkillRootsView,
  SkillView,
} from "@eta/client-contracts";
import { effect, signal, untracked, View, windowSize } from "nsh";
import { colors, grow, row, SmoothScroll } from "../../../components";
import {
  border,
  control,
  icon,
  space,
  weight,
} from "../../../components/tokens";
import { uiText, useText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  BackButton,
  Button,
  CheckControl,
  ConfirmDialog,
  dialogWidth,
  Label,
  Modal,
  SettingCell,
  SettingGroup,
  SettingRow,
  WarningLine,
} from "../../../ui";
import { Failure, skillFailure, type SkillFailure } from "./failure";
import {
  alsoReading,
  commitLike,
  type Given,
  marksOf,
  sourceParts,
  sourceShort,
  tickBlocked,
} from "./library";
import { SkillMarks } from "./marks";
import { SkillFiles } from "./skill-files";
import { PlacementLine, type PlacementChoice } from "./placement";

/** How much of a skill's dialog its body takes off a phone; less where the window is short. */
const dialogBodyHeight = 640;

/** What is under way in the dialog: one thing at a time. */
type At = "" | "agents" | "resolve" | "check" | "update" | "remove";

/**
 * One skill of the library: what it is and where it came from; the agents it is ticked for,
 * saved as the whole list; every folder it is placed in and how it stands there, with the
 * user's choice where something else is in the way; and what can be done with it (the file
 * edited, a git skill checked for updates, the skill removed). A full page on a phone.
 */
export function SkillDialog(props: {
  skill: SkillView;
  phone: boolean;
  agents: import("./library").LibraryTarget[];
  roots: SkillRootsView | undefined;
  /** This computer, as the machines list names it. */
  primaryId: string | undefined;
  projects: ProjectView[];
  onEdit: () => void;
  /** Another file of the folder is to be read, where the list opens its editor. */
  onRead: (path: string) => void;
  /** It left the library. */
  onRemoved: () => void;
  onClose: () => void;
}) {
  const host = useHost();
  const c = colors();
  const text = useText();
  const phone = () => props.phone;
  /** The skill as the last call answered it, until the host's own copy of that answer lands. */
  const answered = signal<SkillView | undefined>(undefined);
  effect(() => {
    props.skill;
    untracked(() => answered.set(undefined));
  });
  const skill = () => answered() ?? props.skill;
  const at = signal<At>("");
  const working = () => at() !== "";
  const failure = signal<SkillFailure | undefined>(undefined);
  /** A confirmation that stands: updating a copy that was changed here, removing the skill. */
  const confirming = signal<"" | "update" | "remove">("");
  const confirmFailure = signal<SkillFailure | undefined>(undefined);
  const bodyHeight = () =>
    Math.min(dialogBodyHeight, windowSize().height - space[64] * 2);

  /** Does what was asked, saying why where it was asked; false when it did not go through. */
  async function attempt(
    where: typeof failure,
    kind: At,
    work: () => Promise<{ skill?: SkillView }>,
  ): Promise<boolean> {
    if (working()) return false;
    at.set(kind);
    where.set(undefined);
    try {
      const result = await work();
      if (result.skill) answered.set(result.skill);
      return true;
    } catch (problem) {
      where.set(skillFailure(problem));
      return false;
    } finally {
      at.set("");
    }
  }
  const setAgents = (agents: string[]) =>
    attempt(failure, "agents", () =>
      host.call("skills", "setAgents", { id: skill().id, agents }),
    );
  const resolve = (where: string, choice: PlacementChoice) =>
    attempt(failure, "resolve", () =>
      host.call("skills", "resolve", {
        id: skill().id,
        where,
        choice,
      }),
    );
  const check = () =>
    attempt(failure, "check", () =>
      host.call("skills", "checkUpdate", { id: skill().id }),
    );
  async function applyUpdate(replaceEdited: boolean) {
    // From its confirmation, a refusal is said there; the dialog stays to be read again.
    const fromConfirm = confirming() === "update";
    const done = await attempt(
      fromConfirm ? confirmFailure : failure,
      "update",
      () =>
        host.call("skills", "applyUpdate", {
          id: skill().id,
          ...(replaceEdited ? { replaceEdited: true } : {}),
        }),
    );
    if (done && fromConfirm) confirming.set("");
  }
  /** A copy changed here is not replaced without asking: the changed one goes to the backups. */
  const pressUpdate = () => {
    if (skill().edited) {
      confirmFailure.set(undefined);
      confirming.set("update");
    } else void applyUpdate(false);
  };
  async function remove() {
    const done = await attempt(confirmFailure, "remove", () =>
      host.call("skills", "remove", { id: skill().id }),
    );
    if (done) props.onRemoved();
  }

  const agentName = (id: string) =>
    props.agents.find((agent) => assignedTo(agent, [id]))?.name ?? id;
  const also = () =>
    alsoReading(props.agents, skill().agents, props.roots, props.primaryId);
  /** The skills given to each project, by the project's id. */
  const projectSkills = () => host.section<Given>("skills", "projects") ?? {};
  const marks = () =>
    // A folder that is gone is said in a line of its own below, with the way on from there.
    marksOf(skill(), projectSkills()).filter((mark) => mark.key !== "missing");
  const userPlacements = () =>
    skill().placements.filter((one) => one.scope === "user");
  /** Where it is placed inside each project it is given to, the project named. */
  const inProjects = () =>
    skill().projects.map((projectId) => ({
      projectId,
      placements:
        projectSkills()[projectId]?.find((one) => one.skillId === skill().id)
          ?.placements ?? [],
    }));
  const projectName = (id: string) =>
    props.projects.find((one) => one.id === id)?.name ?? id;
  /** What the last look at the repository found, as the row says it. */
  const found = (): {
    text: string;
    tone: "muted" | "ink" | "warning" | "red";
    note: string | undefined;
  } => {
    const update = skill().update;
    switch (update?.state) {
      case "current":
        return {
          text: uiText("libraryUpdateCurrent"),
          tone: "muted",
          note: undefined,
        };
      case "available":
        return {
          text: uiText("libraryUpdateAvailable"),
          tone: "ink",
          note: update.note ?? undefined,
        };
      case "gone":
        return {
          text: uiText("libraryUpdateGone"),
          tone: "warning",
          note: update.note ?? undefined,
        };
      case "failed":
        return {
          text: uiText("libraryUpdateFailed"),
          tone: "red",
          note: update.note ?? undefined,
        };
      default:
        return {
          text: uiText("libraryNotChecked"),
          tone: "muted",
          note: undefined,
        };
    }
  };
  const note = () => found().note;

  const header = () => (
    <If when={phone()}>
      <View
        style={{
          ...row,
          height: space[48],
          flexShrink: 0,
          gap: space[4],
          paddingHorizontal: space[8],
          borderBottomWidth: border.hair,
          borderColor: c().border,
        }}
      >
        <BackButton
          size={control.touch}
          iconSize={icon.md}
          onPress={props.onClose}
        />
        <Label weight={weight.strong} lines={1} style={{ flex: 1 }}>
          {skill().name}
        </Label>
        <Button
          label={uiText("edit")}
          size={control.md}
          style={{ paddingHorizontal: space[12], flexShrink: 0 }}
          disabled={working() || skill().missing}
          onPress={props.onEdit}
        />
      </View>
    </If>
  );
  const body = () => (
    <View
      style={{
        gap: space[16],
        paddingTop: space[16],
        paddingBottom: space[24],
      }}
    >
      {/* What it is, and where it came from */}
      <View style={{ gap: space[4], paddingHorizontal: space[16] }}>
        <If when={skill().description}>
          <Label variant="small" tone="mutedInk">
            {skill().description}
          </Label>
        </If>
        <Label variant="caption" tone="muted">
          {sourceShort(skill().source)}
        </Label>
        <Label variant="small" tone="muted" mono lines={2}>
          {sourceParts(skill().source).join(" · ")}
        </Label>
        <SkillMarks marks={marks()} top />
        <If when={skill().frontmatter === "unreadable"}>
          <Label variant="small" tone="muted" style={{ paddingTop: space[4] }}>
            {uiText("libraryUnreadableNote")}
          </Label>
        </If>
        <If when={skill().missing}>
          <WarningLine text={uiText("libraryMissingNote")} />
        </If>
      </View>

      {/* Who reads it */}
      <SettingGroup
        title={text(host.can("agents.library") ? "runtimes" : "agents")}
      >
        <SettingCell>
          <View
            style={{
              paddingHorizontal: space[16],
              paddingTop: space[8],
              paddingBottom: space[12],
              gap: space[4],
            }}
          >
            <Each of={props.agents} key={(agent) => agent.id}>
              {(agent) => {
                const blocked = () =>
                  tickBlocked(agent(), props.roots, props.primaryId);
                return (
                  <View style={{ gap: space[2], paddingBottom: space[4] }}>
                    <CheckControl
                      label={agent().name}
                      checked={assignedTo(agent(), skill().agents)}
                      size={icon.md}
                      disabled={working() || blocked() !== undefined}
                      // A row of its own: the box, then the name beside it.
                      style={{
                        ...row,
                        ...grow,
                        minHeight: control.lg,
                        gap: space[8],
                      }}
                      onChange={(checked) =>
                        void setAgents(
                          checked
                            ? [...skill().agents, agent().id]
                            : withoutTarget(agent(), skill().agents),
                        )
                      }
                    >
                      <Label tone={blocked() ? "muted" : "ink"}>
                        {agent().name}
                      </Label>
                    </CheckControl>
                    <If when={blocked()}>
                      {(why) => (
                        <Label
                          variant="caption"
                          tone="muted"
                          style={{ paddingLeft: icon.md + space[8] }}
                        >
                          {uiText(why())}
                        </Label>
                      )}
                    </If>
                  </View>
                );
              }}
            </Each>
            <If when={also().length > 0}>
              <Label
                variant="small"
                tone="muted"
                style={{ paddingTop: space[4] }}
              >
                {uiText("librarySharedFolderNote", {
                  names: also()
                    .map((agent) => agent.name)
                    .join(", "),
                })}
              </Label>
            </If>
            <Label
              variant="small"
              tone="muted"
              style={{ paddingTop: space[4] }}
            >
              {uiText(
                host.can("agents.library")
                  ? "libraryAgentsHintRuntime"
                  : "libraryAgentsHint",
              )}
            </Label>
            <If when={failure()}>{(why) => <Failure failure={why()} />}</If>
          </View>
        </SettingCell>
      </SettingGroup>

      {/* Where it is placed */}
      <SettingGroup title={uiText("libraryWhere")}>
        <If when={userPlacements().length === 0}>
          <SettingCell>
            <View style={{ padding: space[16] }}>
              <Label variant="small" tone="muted">
                {uiText(
                  host.can("agents.library")
                    ? "libraryNotPlacedRuntime"
                    : "libraryNotPlaced",
                )}
              </Label>
            </View>
          </SettingCell>
        </If>
        <Each of={userPlacements()} key={(one) => one.where}>
          {(one) => (
            <SettingCell>
              <View style={{ padding: space[16] }}>
                <PlacementLine
                  placement={one()}
                  agentName={agentName}
                  busy={working()}
                  onResolve={(choice) => void resolve(one().where, choice)}
                />
              </View>
            </SettingCell>
          )}
        </Each>
      </SettingGroup>
      <If when={inProjects().length > 0}>
        <SettingGroup title={uiText("libraryProjects")}>
          <Each of={inProjects()} key={(one) => one.projectId}>
            {(one) => (
              <SettingCell>
                <View style={{ padding: space[16], gap: space[8] }}>
                  <Label weight={weight.medium} lines={1}>
                    {projectName(one().projectId)}
                  </Label>
                  <Each of={one().placements} key={(place) => place.where}>
                    {(place) => (
                      <PlacementLine
                        placement={place()}
                        busy={working()}
                        onResolve={(choice) =>
                          void resolve(place().where, choice)
                        }
                      />
                    )}
                  </Each>
                </View>
              </SettingCell>
            )}
          </Each>
        </SettingGroup>
      </If>

      {/* The skill's folder: its own file, and the others to read */}
      <If when={!skill().missing && host.can("skills.files")}>
        <SettingGroup title={uiText("libraryFiles")}>
          <SkillFiles
            skillId={skill().id}
            onEdit={props.onEdit}
            onRead={props.onRead}
          />
        </SettingGroup>
      </If>

      {/* What can be done with it; on a phone the file is edited from the page's own header */}
      <SettingGroup title={uiText("libraryActions")}>
        <If when={!phone()}>
          <SettingRow name={uiText("libraryEditFile")}>
            <Button
              label={uiText("edit")}
              disabled={working() || skill().missing}
              onPress={props.onEdit}
            />
          </SettingRow>
        </If>
        <If when={skill().source.kind === "git"}>
          <SettingCell>
            <View
              style={{
                paddingHorizontal: space[16],
                paddingVertical: space[8],
                gap: space[4],
              }}
            >
              <View style={{ ...row, gap: space[16], alignItems: "center" }}>
                <Label style={{ flex: 1 }}>
                  {uiText("libraryCheckUpdates")}
                </Label>
                <Button
                  label={uiText("libraryCheck")}
                  busy={at() === "check"}
                  disabled={working() || skill().missing}
                  onPress={() => void check()}
                />
              </View>
              <View style={{ ...row, gap: space[4], alignItems: "center" }}>
                <Label
                  variant="small"
                  tone={found().tone}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {found().text}
                </Label>
                <If when={note()}>
                  {(said) => (
                    <Label
                      variant="small"
                      tone={found().tone}
                      mono={commitLike(said())}
                      lines={1}
                    >
                      {`· ${said()}`}
                    </Label>
                  )}
                </If>
                <If when={skill().update?.state === "available"}>
                  <Button
                    label={uiText("update")}
                    disabled={working()}
                    onPress={pressUpdate}
                  />
                </If>
              </View>
            </View>
          </SettingCell>
        </If>
        <SettingRow name={uiText("libraryRemove")}>
          <Button
            label={uiText("remove2")}
            disabled={working()}
            onPress={() => {
              confirmFailure.set(undefined);
              confirming.set("remove");
            }}
          />
        </SettingRow>
      </SettingGroup>
    </View>
  );

  return (
    <Modal
      title={skill().name}
      phone={phone()}
      phonePage={phone()}
      hideHeader={phone()}
      height={phone() ? "100%" : undefined}
      width={dialogWidth.lg}
      dismissible={!working()}
      onClose={props.onClose}
    >
      {header()}
      <SmoothScroll
        style={phone() ? grow : { maxHeight: bodyHeight() }}
        scrollbar={false}
      >
        {body()}
      </SmoothScroll>
      <If when={confirming() === "update"}>
        <ConfirmDialog
          title={uiText("libraryUpdateEditedTitle")}
          description={uiText("libraryUpdateEditedBody")}
          confirmLabel={uiText("update")}
          tone="plain"
          phone={phone()}
          busy={at() === "update"}
          error={confirmFailure()?.text}
          onConfirm={() => void applyUpdate(true)}
          onClose={() => confirming.set("")}
        />
      </If>
      <If when={confirming() === "remove"}>
        <ConfirmDialog
          title={uiText("libraryRemoveTitle", { name: skill().name })}
          description={uiText(
            host.can("agents.library")
              ? "libraryRemoveBodyRuntime"
              : "libraryRemoveBody",
          )}
          confirmLabel={uiText("libraryRemove")}
          tone="danger"
          phone={phone()}
          busy={at() === "remove"}
          error={confirmFailure()?.text}
          onConfirm={() => void remove()}
          onClose={() => confirming.set("")}
        />
      </If>
    </Modal>
  );
}
