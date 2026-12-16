import { DirectoryPicker, projectLocation } from "../projects/directories";
import { createDirectoryChoice } from "../projects/directory-choice";
import type {
  ConversationResults,
  MachineView,
  ProjectView,
} from "@eta/client-contracts";
import type { Layout } from "../../components";
import type { ChatListKind } from "../../navigation/chat-list-tab";
import { effect, keymap } from "nsh";
import { signal, View } from "nsh";
import {
  Button,
  colors,
  dialogWidth,
  Field,
  grow,
  Icon,
  Label,
  Modal,
  row,
  SmoothScroll,
} from "../../components";
import { CheckControl } from "../../components/check-control";
import { control, icon, radius, space, weight } from "../../components/tokens";
import { localizedText, uiText } from "../../i18n";
import { agentsOnMachine } from "../../services/agent-machine";
import { useHost } from "../../services/host";
import { useLoadState } from "../../services/load-status";
import { Callout } from "../../ui";
import {
  type HostChoice,
  isHostChoice,
  useHostChoices,
} from "../hosts/host-choices";
import { HostSelector } from "../hosts/host-selector";
import { ConnectMachineButton } from "../../components/machine-link";
import { AddProjectDialog } from "../projects/add/add-project-dialog";
import { AgentEditor } from "../settings/agents/editor";
import { ConversationMembers } from "./conversation-members";
import {
  machineRefusal,
  machineRefusalText,
} from "../../services/machine-refusal";
import { failureText, placeFailure } from "./place-errors";

/** The dialog's height off phones; on a phone the sheet takes part of the screen for each step. */
const dialogHeight = 560;
const phoneSheetHeight = { project: "70%", members: "86%" } as const;
/** The footer bar with the step's buttons. */
const footerHeight = { phone: 56, desktop: 52 } as const;
/** A project row's height off phones. */
const projectRowHeight = space[48];
/** How long a typed filter waits for the rest of it. */
const filterDebounce = 200;

/** A project as the first step lists it: with the machine it is on. */
interface ProjectRow {
  project: ProjectView;
  /** The machine's name, or nothing for this computer. */
  machine: string | undefined;
}

/**
 * New chat (after orca's new-conversation flow turned around): it works in one project or several,
 * ticked first, on the host picked above the list (this computer, or an SSH host, as a project is
 * added on); one not there yet is added on the spot, and ticked. The order they are ticked in is
 * their order: the first is where the members' sessions start. Then the chat's name and its
 * members, which are the agents of the machine those projects are on (all of them on one machine),
 * and no other. A chat picks one member. A group chat picks at least two, and one of them may be
 * its steward. Where that machine has no agent yet, the agent creator opens at once, as a project
 * is added on the spot: on the machine, and ticked once it is made.
 *
 * With no project ticked, a chat is a general one: it lives in its one agent's own directory,
 * any machine's agent may be that one, and no steward is chosen, since its agent answers. A group
 * chat cannot skip the project: it works in one.
 */
export function NewGroup(props: {
  layout: Layout;
  /**
   * Which scene opened this. A chat is one member, and may be a general chat. A group chat is at
   * least two members in a project. Absent is a chat.
   */
  scene?: ChatListKind;
  /** Opened from a project's page: its project is picked already. */
  projectId?: string | undefined;
  onClose: () => void;
  onOpen: (id: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const phone = () => props.layout === "phone";
  /** A group chat is the other scene: at least two members, and a project. */
  const groupScene = () => props.scene === "group";
  const step = signal<"project" | "members">(
    props.projectId === undefined ? "project" : "members",
  );
  /** The projects ticked, by id, in the order they were ticked: the first is the chat's own. */
  const pickedIds = signal<string[]>(
    props.projectId === undefined ? [] : [props.projectId],
  );
  /** The projects ticked, in that order; one whose project left the list drops out. */
  const picked = () =>
    pickedIds()
      .map((id) => host.projects().find((one) => one.id === id))
      .filter((one): one is ProjectView => one !== undefined);
  /** The first ticked: the machine the members are on, and where their sessions start. */
  const project = () => picked()[0];
  const singleProject = () => host.can("projects.addDirectory");
  const directories = createDirectoryChoice(project);
  const canProceed = () =>
    (!groupScene() || !!project()) && directories.valid();
  /** The host chosen, as the picker names it (this computer by the primary machine's id). */
  const choices = useHostChoices();
  const value = signal<string | undefined>(
    project()?.machineId ?? choices()[0]?.machineId,
  );
  const choice = (): HostChoice | undefined => {
    const all = choices();
    return all.find((one) => isHostChoice(value(), one, all[0]!));
  };
  /** The list's filter; a path or a name. */
  const filter = signal("");
  const shownFilter = signal("");
  /** The project row the arrow keys walked to. */
  const active = signal(0);
  const adding = signal(false);
  /** The agent creator, open; and whether it opened for this arrival at the members. */
  const addingAgent = signal(false);
  const askedForAgent = signal(false);
  /** How the agents stand: the creator opens only once they are here and the machine has none. */
  const load = useLoadState({ targets: () => ["agents"] });
  const saving = signal(false);
  const failure = signal<string | undefined>(undefined);
  /** The machine the failure was about, when it is one not connected. */
  const failureMachine = signal("");
  /** The chat's name; none means the host names it. */
  const name = signal("");

  const primaryId = () =>
    host.list<MachineView>("machines").find((one) => one.kind === "primary")
      ?.id;
  /** The machine's name as the picker lists it (an SSH host is a machine of its own there). */
  const machineName = (id: string | undefined) =>
    id === undefined || id === primaryId()
      ? uiText("sshHostThisComputer")
      : (choices().find((one) => one.machineId === id)?.name ??
        uiText("sshHostThisComputer"));
  /** Whether a project is on the host chosen: this computer by the primary's id (or nothing), an SSH host by its machine. */
  const onChosen = (one: ProjectView) => {
    const machine = choice()?.machineId ?? primaryId();
    return (one.machineId || primaryId()) === machine;
  };
  /** The projects a chat can be made in: the user's own, not put away, on the host chosen. */
  const rows = (): ProjectRow[] =>
    host
      .projects()
      .filter((one) => one.kind === "project" && !one.archived && onChosen(one))
      .map((one) => ({
        project: one,
        machine: choice()?.ssh ? choice()!.name : undefined,
      }))
      .sort((a, b) => a.project.name.localeCompare(b.project.name));
  const visible = (): ProjectRow[] => {
    const words = shownFilter().trim().toLowerCase();
    if (!words) return rows();
    return rows().filter(
      (one) =>
        one.project.name.toLowerCase().includes(words) ||
        one.project.display.toLowerCase().includes(words) ||
        one.project.directories?.some((d) =>
          d.path.toLowerCase().includes(words),
        ),
    );
  };
  /** Whether a project is ticked already. */
  const ticked = (id: string) => pickedIds().includes(id);
  /** The ticked projects' names, in their order: what the line above the list says. */
  const pickedNames = () =>
    picked()
      .map((one) => one.name)
      .join(", ");
  // Only legacy hosts accept a list of projects.
  const tick = (id: string) => {
    pickedIds.set(
      ticked(id)
        ? pickedIds().filter((one) => one !== id)
        : singleProject()
          ? [id]
          : [...pickedIds(), id],
    );
    failure.set(undefined);
  };
  const agents = () => {
    const one = project();
    // Without a bound project (general chat), any available agent can run the bot in its own home.
    if (!one) return host.people();
    return agentsOnMachine(host.agents(), one.machineId, primaryId());
  };
  /**
   * Whether several members may be picked, one of them the steward or none. Only a group chat,
   * and only once it has a project: a chat is one member, and a general chat lives in that one
   * agent's own directory.
   */
  const several = () => groupScene() && project() !== undefined;
  /** The members ticked; the first agent is, until the person chooses. */
  const memberIds = signal<string[] | undefined>(undefined);
  const members = () =>
    memberIds() ??
    agents()
      .slice(0, 1)
      .map((one) => one.id);
  const steward = signal<string | null | undefined>(undefined);
  const currentSteward = (): string | null => {
    const now = members();
    const chosen = steward();
    // A chat of several may have no steward at all.
    if (now.length > 1 && chosen === null) return null;
    if (chosen !== null && chosen !== undefined && now.includes(chosen))
      return chosen;
    // One member is a bot, and its agent answers whether a steward was named or not: the host
    // reads it so, whatever is sent.
    return now[0] ?? null;
  };
  effect(() => {
    // Come to the members of a machine with no agent, and the agents being all here: the creator
    // opens at once. Once for an arrival: cancelled, it stays shut until asked for from the list.
    if (step() !== "members" || askedForAgent() || addingAgent()) return;
    if (load.shown() !== "empty" || agents().length > 0) return;
    askedForAgent.set(true);
    addingAgent.set(true);
  });

  const toggleAgent = (id: string) => {
    // A chat has the one member, wherever its agent runs.
    if (!several()) {
      memberIds.set([id]);
      steward.set(undefined);
      return;
    }
    const now = members();
    const next = now.includes(id)
      ? now.filter((member) => member !== id)
      : [...now, id];
    memberIds.set(next);
    if (!next.length || (steward() === id && !next.includes(id)))
      steward.set(undefined);
  };

  // A filter waits for the typing to rest.
  let filterTimer: ReturnType<typeof setTimeout> | undefined;
  const typed = (text: string) => {
    filter.set(text);
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => {
      shownFilter.set(text);
      active.set(0);
    }, filterDebounce);
  };

  function previous() {
    if (saving()) return;
    failure.set(undefined);
    // Back from the members is the projects again, with what was ticked still ticked.
    if (step() === "members") {
      step.set("project");
      return;
    }
    props.onClose();
  }
  /** On to the members: the projects ticked are the chat's, or none for a general chat. */
  function next() {
    if (saving() || !canProceed()) return;
    askedForAgent.set(false);
    memberIds.set(undefined);
    steward.set(undefined);
    failure.set(undefined);
    step.set("members");
  }
  async function start() {
    const all = picked();
    const one = all[0];
    if (!canProceed() || members().length === 0 || saving()) return;
    saving.set(true);
    failure.set(undefined);
    try {
      const created = await host.call<ConversationResults["create"]>(
        "conversations",
        "create",
        {
          ...(one
            ? {
                projectId: one.id,
                ...(singleProject()
                  ? directories.args()
                  : { projectIds: all.map((each) => each.id) }),
              }
            : {}),
          ...(name().trim() ? { name: name().trim() } : {}),
          agentIds: members(),
          stewardId: currentSteward(),
        },
      );
      props.onClose();
      props.onOpen(created.conversation.id);
    } catch (problem) {
      failure.set(
        machineRefusalText(problem, host.names) ??
          failureText(placeFailure(problem)),
      );
      // A machine not connected is refused by its id: the way to connect it is offered beside the failure.
      const refusal = machineRefusal(problem);
      failureMachine.set(
        refusal?.code === "machine_offline" ? (refusal.machineId ?? "") : "",
      );
      saving.set(false);
    }
  }

  // The arrow keys walk the projects of the first step; Enter ticks or unticks the one walked to.
  keymap.bind(
    {
      down: () => {
        if (step() !== "project" || adding()) return;
        active.set(Math.min(active() + 1, Math.max(visible().length - 1, 0)));
      },
      up: () => {
        if (step() !== "project" || adding()) return;
        active.set(Math.max(active() - 1, 0));
      },
      enter: () => {
        if (step() !== "project" || adding()) return;
        const one = visible()[active()];
        if (one) tick(one.project.id);
      },
    },
    { when: "notEditing" },
  );

  const indexOf = (row: ProjectRow) =>
    visible().findIndex((one) => one.project.id === row.project.id);
  const projectStep = () => (
    <View style={{ gap: space[8] }}>
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          paddingHorizontal: space[16],
        }}
      >
        <Label variant="small" tone="muted">
          {uiText("sshHostLabel")}
        </Label>
        <HostSelector
          layout={phone() ? "phone" : "desktop"}
          value={value()}
          onChange={(machine) => {
            value.set(machine);
            // A chat's projects are all on one machine, so another host is another set of them.
            pickedIds.set([]);
            memberIds.set(undefined);
            steward.set(undefined);
            failure.set(undefined);
            filter.set("");
            shownFilter.set("");
            active.set(0);
          }}
        />
      </View>
      <Label
        variant="small"
        tone="muted"
        style={{ paddingHorizontal: space[16] }}
      >
        {singleProject()
          ? uiText(groupScene() ? "ngOneGroupProject" : "ngOneProject")
          : uiText(groupScene() ? "ngGroupPickProject" : "ngPickProject")}
      </Label>
      <If when={!singleProject() && picked().length > 0}>
        <View
          style={{
            paddingHorizontal: space[16],
            gap: space[2],
          }}
        >
          <Label variant="small" lines={2}>
            {uiText("ngPicked", { projects: pickedNames() })}
          </Label>
          <Label variant="caption" tone="muted" lines={2}>
            {uiText("ngFirstIsHome", { project: project()?.name ?? "" })}
          </Label>
        </View>
      </If>
      <If when={!singleProject() && picked().length === 0}>
        <Label
          variant="caption"
          tone="muted"
          style={{ paddingHorizontal: space[16] }}
        >
          {uiText(groupScene() ? "ngGroupNothingPicked" : "ngNothingPicked")}
        </Label>
      </If>
      <View
        style={{
          marginHorizontal: space[16],
          borderWidth: 1,
          borderColor: c().strong,
          backgroundColor: c().canvas,
          height: phone() ? control.touch : control.lg,
          justifyContent: "center",
        }}
      >
        <Field
          label={uiText("ngFilter")}
          placeholder={uiText("ngFilterPlaceholder")}
          value={filter()}
          onChange={typed}
          style={{
            height: phone() ? control.touch : control.lg,
            paddingHorizontal: space[12],
            borderWidth: 0,
            backgroundColor: "transparent",
          }}
        />
      </View>
      <If when={rows().length === 0}>
        <Label
          variant="small"
          tone="muted"
          style={{ paddingHorizontal: space[16], paddingVertical: space[12] }}
        >
          {uiText("ngNoProjects")}
        </Label>
      </If>
      <If when={rows().length > 0 && visible().length === 0}>
        <Label
          variant="small"
          tone="muted"
          style={{ paddingHorizontal: space[16], paddingVertical: space[12] }}
        >
          {uiText("ngNoMatch", { query: shownFilter().trim() })}
        </Label>
      </If>
      <View style={{ borderWidth: 1, borderColor: c().border }}>
        <Each of={visible()} key={(one) => one.project.id}>
          {(one, index) => {
            const entry = () => one();
            const at = () => active() === indexOf(entry());
            const on = () => ticked(entry().project.id);
            return (
              <CheckControl
                label={entry().project.name}
                checked={on()}
                onChange={() => tick(entry().project.id)}
                hoverStyle={{ backgroundColor: c().selected }}
                size={icon.md}
                indicatorStyle={{
                  borderColor: on() ? c().ink : c().strong,
                }}
                style={{
                  ...row,
                  alignItems: "center",
                  height: phone() ? control.touch : projectRowHeight,
                  paddingHorizontal: space[12],
                  gap: space[12],
                  cursor: "pointer",
                  backgroundColor: at() ? c().selected : undefined,
                  borderTopWidth: index() === 0 ? 0 : 1,
                  borderColor: c().border,
                }}
              >
                <Icon name="folder" size={icon.md} tone="muted" />
                <View style={{ ...grow, minWidth: 0, gap: space[2] }}>
                  <Label weight={weight.strong} lines={1}>
                    {entry().project.name}
                  </Label>
                  <Label variant="small" tone="muted" lines={1}>
                    {projectLocation(entry().project)}
                  </Label>
                </View>
                {/* Where it stands in the order ticked: the first is where sessions start. */}
                <If when={!singleProject() && on()}>
                  <Label variant="caption" tone="muted">
                    {String(pickedIds().indexOf(entry().project.id) + 1)}
                  </Label>
                </If>
              </CheckControl>
            );
          }}
        </Each>
      </View>
    </View>
  );
  const membersStep = () => {
    const one = project();
    return (
      <>
        <If when={directories.visible()}>
          <View
            style={{
              paddingHorizontal: space[16],
              paddingTop: space[12],
              gap: space[4],
            }}
          >
            <Label variant="small">{uiText("workingDirectories")}</Label>
            <View style={row}>
              <DirectoryPicker choice={directories} phone={phone()} />
            </View>
            <Label variant="caption" tone="muted">
              {uiText("ngDirectoryOrder")}
            </Label>
          </View>
        </If>
        <ConversationMembers
          agents={agents()}
          machineId={one?.machineId}
          several={several()}
          projects={picked().map((each) => ({
            name: each.name,
            path: directories.first()?.display ?? each.display,
          }))}
          machineName={
            one
              ? machineName(
                  one.machineId === primaryId() ? undefined : one.machineId,
                )
              : ""
          }
          name={name()}
          onName={name.set}
          phone={phone()}
          agentIds={members()}
          stewardId={currentSteward()}
          onToggleAgent={toggleAgent}
          onSteward={steward.set}
          onNewAgent={() => addingAgent.set(true)}
        />
      </>
    );
  };
  return (
    <>
      <Modal
        title={uiText(groupScene() ? "ngGroupTitle" : "ngTitle")}
        phone={phone()}
        sheet={phone()}
        overPhoneNavigation={phone()}
        modalFocus
        stepHeader
        onClose={previous}
        width={dialogWidth.lg}
        height={
          phone()
            ? step() === "project"
              ? phoneSheetHeight.project
              : phoneSheetHeight.members
            : dialogHeight
        }
        dismissible={!saving()}
      >
        <View
          style={{
            ...row,
            height: space[40],
            flexShrink: 0,
            paddingHorizontal: phone() ? space[16] : space[20],
            gap: space[12],
            borderBottomWidth: 1,
            borderColor: c().border,
          }}
        >
          <View style={{ ...row, ...grow, gap: space[8] }}>
            <Label variant="caption" tone="muted">
              {step() === "project" ? "1/2" : "2/2"}
            </Label>
            <Label variant="small" weight={weight.strong}>
              {step() === "project"
                ? uiText("ngProjectStep")
                : uiText("ngMemberStep")}
            </Label>
          </View>
          <Label variant="small" tone="muted">
            {step() === "project"
              ? uiText("ngTicked", { count: picked().length })
              : uiText("ngLastStep")}
          </Label>
          <View style={{ ...row, gap: space[4] }}>
            <View
              style={{
                width: space[8],
                height: space[8],
                borderRadius: radius.pill,
                backgroundColor: step() === "members" ? c().faint : c().ink,
              }}
            />
            <View
              style={{
                width: space[8],
                height: space[8],
                borderRadius: radius.pill,
                backgroundColor: step() === "members" ? c().ink : undefined,
                borderWidth: step() === "members" ? 0 : 1,
                borderColor: c().strong,
              }}
            />
          </View>
        </View>
        <SmoothScroll style={grow} scrollbar={false}>
          <If when={step() === "project"} else={membersStep()}>
            {projectStep()}
          </If>
          <If when={failure()}>
            {(why) => (
              <Callout
                tone="danger"
                inline
                alert
                title={why()}
                actions={
                  <ConnectMachineButton
                    machineId={failureMachine()}
                    onConnect={() => failure.set(undefined)}
                  />
                }
              />
            )}
          </If>
        </SmoothScroll>
        <If when={!phone() && step() === "project"}>
          <Label
            variant="caption"
            tone="muted"
            style={{
              paddingHorizontal: space[16],
              paddingVertical: space[4],
              borderTopWidth: 1,
              borderColor: c().border,
            }}
          >
            {project()?.directories?.length === 0
              ? uiText("needProjectDirectory")
              : uiText("ngHint")}
          </Label>
        </If>
        <View
          style={{
            ...row,
            height: phone() ? footerHeight.phone : footerHeight.desktop,
            alignItems: "center",
            gap: space[8],
            paddingHorizontal: phone() ? space[16] : space[20],
            borderTopWidth: 1,
            borderColor: c().border,
          }}
        >
          <Button
            label={step() === "project" ? uiText("cancel") : uiText("back")}
            tone="ghost"
            size={phone() ? control.touch : control.sm}
            disabled={saving()}
            onPress={previous}
          />
          <If when={step() === "project"}>
            <Button
              label={uiText("ngAddProject")}
              tone="ghost"
              size={phone() ? control.touch : control.sm}
              icon="plus"
              disabled={saving()}
              onPress={() => adding.set(true)}
            />
          </If>
          <View style={grow} />
          <If when={step() === "project"}>
            <Button
              label={
                groupScene() || picked().length > 0
                  ? uiText("ngNextMembers")
                  : uiText("ngSkipProject")
              }
              tone="primary"
              size={phone() ? control.touch : control.sm}
              disabled={saving() || !canProceed()}
              onPress={next}
            />
          </If>
          <If when={step() === "members"}>
            <Button
              label={localizedText("Start", "开始")}
              tone="primary"
              size={phone() ? control.touch : control.sm}
              disabled={
                !canProceed() ||
                members().length === 0 ||
                (groupScene() && members().length < 2) ||
                !host.can("conversations.create")
              }
              busy={saving()}
              onPress={() => void start()}
            />
          </If>
        </View>
      </Modal>
      <If when={adding()}>
        <AddProjectDialog
          layout={props.layout}
          // On the host chosen above the list.
          machineId={choice()?.machineId}
          onClose={() => adding.set(false)}
          onAdded={(id) => {
            adding.set(false);
            // Ticked at once, and the list stays: a chat may work in more than one.
            if (!ticked(id)) tick(id);
          }}
        />
      </If>
      <If when={addingAgent()}>
        <AgentEditor
          phone={phone()}
          tablet={props.layout === "tablet"}
          // On the machine the chat's projects are on: an agent elsewhere cannot work in it.
          machineId={project()?.machineId || undefined}
          onClose={() => addingAgent.set(false)}
          onCreated={(agent) => {
            addingAgent.set(false);
            // Ticked for the chat, where it is on the machine after all; it was made to be.
            if (agents().some((one) => one.id === agent.id))
              memberIds.set([...new Set([...members(), agent.id])]);
          }}
        />
      </If>
    </>
  );
}
