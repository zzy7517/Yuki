import type {
  NestedScan,
  PlaceRef,
  ProjectResults,
  SshHostView,
} from "@yuki/client-contracts";
import {
  type JSX,
  keymap,
  cleanup,
  effect,
  signal,
  untracked,
  View,
} from "nsh";
import type { IconName } from "../../../ui/icons";

import { shownWhile } from "../../../ui/pending";
import { Spinner } from "../../../ui/spinner";

import {
  Callout,
  Caption,
  type Layout,
  Button,
  colors,
  dialogWidth,
  focusRing,
  grow,
  Icon,
  Label,
  Modal,
  row,
  SmoothScroll,
  StatusDot,
  control,
  icon,
  opacity,
  space,
  weight,
  CheckControl,
} from "../../../ui";

import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import {
  sshConnectionNotes,
  sshSettling,
  sshStatus,
  sshUp,
  sshVerbLabel,
  useSshConnections,
  useSshSaid,
} from "../../../services/ssh-hosts";
import {
  type HostChoice,
  isHostChoice,
  useHostChoices,
} from "../../hosts/host-choices";
import { useHostConnect } from "../../hosts/host-list";
import { HostSelector } from "../../hosts/host-selector";
import { SshDetailsDialog } from "../../settings/ssh/ssh-details-dialog";
import { ForgetKeyLine } from "../../settings/ssh/forget-key";
import { placeFailure } from "../place-errors";
import { projectFailure, type ProjectFailure } from "../project-failure";
import { toastAddedMany, useAddProject } from "./added";
import { CloneStep } from "./clone-step";
import { CreateStep } from "./create-step";
import { FolderBrowser } from "./folder-browser";

/** The three ways of adding a project, as orca's menu and start step have them. */
export type AddWay = "browse" | "clone" | "create";
/** Where the dialog stands: the start, one way, or the repositories found in a folder. */
type AddStep = "add" | AddWay | "nested";

/** The dialog's height off phones, by step: the start's cards, the browser's list, a form, the list of repositories. */
const dialogHeight = {
  add: 420,
  browse: 500,
  clone: 400,
  create: 480,
  nested: 520,
} as const;
/** How much taller the start is while it says how the host's connection goes. */
const panelHeight = 180;
/** The list of repositories found in a folder scrolls within this (orca's). */
const nestedListHeight = 256;
/** A card's height at least: two lines and the room around them. */
const cardHeight = 64;

/** The ways in the order the arrow keys walk them. */
const ways = (): AddWay[] => ["browse", "clone", "create"];
const wayTitle = (way: AddWay): string =>
  way === "browse"
    ? uiText("apBrowseMenu")
    : way === "clone"
      ? uiText("apCloneMenu")
      : uiText("apCreateMenu");
const wayIcon = (way: AddWay): IconName =>
  way === "browse" ? "folder" : way === "clone" ? "globe" : "plus";

/** What the start step is doing, with its way to stop it. */
interface Busy {
  label: string;
  stop?: () => void;
}

/**
 * Add a project, after orca's `AddRepoDialog`: from the start, browse for a folder that is
 * there (on this computer or on an SSH host, with the same browser), clone one from a URL, or
 * make a new one; a folder with repositories in it offers to import them apart. A folder that
 * is no repository asks first whether it is added as it is. What is added already is said,
 * not refused, and the project's page opens. A host that is not up is connected where it is
 * chosen, and how that goes is drawn here until it is up.
 */
export function AddProjectDialog(props: {
  layout: Layout;
  /** Opened on one way by the menu, which has no way back to the start (unless the start was shown to bring its host up). */
  way?: AddWay;
  machineId?: string | undefined;
  /** The start says a project is how one gets started: there is none yet. */
  empty?: boolean;
  onClose: () => void;
  onAdded: (id: string) => void;
}): JSX.Element {
  const host = useHost();
  const phone = (): boolean => props.layout === "phone";
  /** The host chosen, as the picker names it (this computer by the primary machine's id). */
  const value = signal<string | undefined>(props.machineId);
  const choices = useHostChoices();
  const keeps = useSshConnections();
  const adding = useAddProject();
  const connect = useHostConnect();
  const busy = signal<Busy | undefined>();
  const failure = signal<ProjectFailure | undefined>();
  /** A scan with repositories in it, to import them apart. */
  const scan = signal<
    | {
        folder: PlaceRef;
        machineId: string | undefined;
        found: NestedScan;
      }
    | undefined
  >();
  /** A folder that is no repository, asking whether it is added as it is. */
  const plain = signal<
    | {
        folder: PlaceRef;
        machineId: string | undefined;
        looked: string | undefined;
      }
    | undefined
  >();
  /** What a way has to do before the dialog leaves it or closes (a clone to stop). */
  let beforeLeave: (() => void) | undefined;
  /** A clone is running: the X and Escape wait for its Back, which stops it. */
  const cloning = signal(false);
  /** A way's form is replaced by the folder browser, which is taller than the form. */
  const picking = signal(false);
  /** Optional opt-in to create a cross-machine Git project when adding a local Git folder. */
  const saveAsGit = signal(false);
  /** Paths already imported during the current nested batch so retries skip them. */
  const importedPaths = signal<string[]>([]);
  const firstImportedId = signal<string | undefined>();

  const choice = (): HostChoice | undefined => {
    const all = choices();
    return all.find((one) => isHostChoice(value(), one, all[0]!));
  };
  /** The machine a project goes on; the primary's own id for this computer. */
  const machineId = (): string | undefined => choice()?.machineId;
  const ssh = (): SshHostView | undefined => choice()?.ssh;
  const remote = (): boolean => ssh() !== undefined;
  /** The machine as places and projects name it: this computer is named by nothing. */
  const place = (): string | undefined => (remote() ? machineId() : undefined);
  /** Whether the host chosen can be asked for a folder now. */
  const ready = (): boolean => {
    const one = ssh();
    return one === undefined || !keeps() || sshUp(one);
  };
  /**
   * The menu's way, held while the host it was chosen for is not up: the start is shown for
   * the connection, and the way follows by itself once the host is.
   */
  const held = signal<AddWay | undefined>(
    props.way !== undefined && !untracked(ready) ? props.way : undefined,
  );
  const step = signal<AddStep>(held() ? "add" : (props.way ?? "add"));
  /** Whether the start was shown before the menu's way (for its host's connection): Back returns to it then. */
  const fromStart = signal(held() !== undefined);
  effect(() => {
    const way = held();
    if (way === undefined || !ready()) {
      return;
    }
    held.set(undefined);
    failure.set(undefined);
    step.set(way);
  });
  effect(() => {
    step();
    cleanup(() => {
      beforeLeave = undefined;
    });
  });

  /** Whether the start says how the host chosen is being connected, or why it is not up. */
  const panel = (): boolean =>
    step() === "add" && ssh() !== undefined && keeps() && !ready();
  /** The dialog's height off phones: the browser's while it is shown, whichever step it stands in for. */
  const height = (): number => {
    const base =
      (step() === "clone" || step() === "create") && picking()
        ? dialogHeight.browse
        : dialogHeight[step()];
    return base + (panel() ? panelHeight : 0);
  };
  const title = (): string =>
    step() === "add"
      ? uiText("apStartTitle")
      : step() === "browse"
        ? uiText("apBrowserTitle")
        : step() === "clone"
          ? uiText("apCloneTitle")
          : step() === "create"
            ? uiText("apCreateTitle")
            : uiText("apNestedTitle");

  function close(): void {
    if (busy()?.stop) {
      return;
    }
    beforeLeave?.();
    props.onClose();
  }
  /**
   * Back: to the start, clearing what the way had. A way the menu opened has no start behind
   * it and closes instead, unless the start was shown for its host's connection.
   */
  function back(): void {
    if (busy()?.stop) {
      return;
    }
    beforeLeave?.();
    failure.set(undefined);
    if (props.way !== undefined && !fromStart()) {
      props.onClose();
    } else {
      step.set("add");
    }
  }
  function go(way: AddWay): void {
    if (beforeLeave) {
      return;
    }
    failure.set(undefined);
    step.set(way);
  }
  /** Adds the folder as it is; what the host refuses is said on the start step. */
  async function addFolder(
    folder: PlaceRef,
    machine: string | undefined,
    label: string,
    asGit = false,
  ): Promise<void> {
    busy.set({ label });
    failure.set(undefined);
    try {
      await adding.add(folder, machine, props.onAdded, asGit);
    } catch (problem) {
      busy.set(undefined);
      step.set("add");
      failure.set(projectFailure(problem));
    }
  }
  /** A folder chosen: looked into for repositories first, where the host can; then added, offered as several, or asked about. */
  async function picked(folder: PlaceRef): Promise<void> {
    const machine = place();
    if (!host.can("projects.scanNested")) {
      void addFolder(folder, machine, uiText("apOpening"));
      return;
    }
    // Said on the start step, which says what it is doing and offers to stop.
    step.set("add");
    let looking = true;
    const isLooking = (): boolean => looking;
    busy.set({
      label: uiText("apScanning"),
      stop: () => {
        looking = false;
        busy.set(undefined);
      },
    });
    let found: NestedScan;
    try {
      found = await host.call<NestedScan>("projects", "scanNested", {
        path: folder.path,
        machineId: machine,
      });
    } catch (problem) {
      busy.set(undefined);
      // A host that says it cannot look through a host's folders yet does not stand in the
      // way: the folder is added as it is, as on a host that never heard of looking.
      if (placeFailure(problem).code === "unsupported") {
        await addFolder(folder, machine, uiText("apOpening"));
        return;
      }
      step.set("add");
      failure.set(projectFailure(problem));
      return;
    }
    if (!isLooking()) {
      return;
    }
    if (found.itself) {
      await addFolder(folder, machine, uiText("apOpening"), saveAsGit());
      return;
    }
    busy.set(undefined);
    if (found.repositories.length > 0) {
      importedPaths.set([]);
      firstImportedId.set(undefined);
      scan.set({ folder, machineId: machine, found });
      step.set("nested");
      return;
    }
    plain.set({
      folder,
      machineId: machine,
      looked: found.truncated ? uiText("apLookedThreeDown") : undefined,
    });
  }
  /** The repositories chosen in a folder, each a project; one toast says how many. */
  async function importThese(paths: string[]): Promise<void> {
    const remaining = paths.filter((path) => !importedPaths().includes(path));
    if (remaining.length === 0) {
      const first = firstImportedId();
      if (first !== undefined) {
        props.onAdded(first);
      }
      return;
    }
    busy.set({ label: uiText("apImporting") });
    failure.set(undefined);
    try {
      for (const path of remaining) {
        const result = await host.call<ProjectResults["add"]>(
          "projects",
          "add",
          {
            machineId: scan()!.machineId,
            path,
          },
        );
        if (firstImportedId() === undefined) {
          firstImportedId.set(result.project.id);
        }
        importedPaths.update((done) =>
          done.includes(path) ? done : [...done, path],
        );
      }
      toastAddedMany(importedPaths().length);
      const first = firstImportedId();
      if (first !== undefined) {
        props.onAdded(first);
      } else {
        busy.set(undefined);
      }
    } catch (problem) {
      busy.set(undefined);
      failure.set(projectFailure(problem));
    }
  }

  // The arrow keys walk the three ways of the start step; Enter takes the one walked to.
  const active = signal(0);
  keymap.bind(
    {
      down: () => {
        if (step() !== "add" || busy() || !ready()) {
          return;
        }
        active.set(Math.min(active() + 1, ways().length - 1));
      },
      up: () => {
        if (step() !== "add" || busy() || !ready()) {
          return;
        }
        active.set(Math.max(active() - 1, 0));
      },
      enter: () => {
        if (step() !== "add" || busy() || !ready()) {
          return;
        }
        go(ways()[active()]!);
      },
    },
    { when: "notEditing" },
  );
  effect(() => {
    step();
    active.set(0);
  });

  return (
    <>
      <Modal
        title={title()}
        subtitle={
          step() === "add" && props.empty === true
            ? uiText("apStartNone")
            : undefined
        }
        phone={phone()}
        sheet={phone()}
        phonePage={phone()}
        overPhoneNavigation={phone()}
        modalFocus
        stepHeader
        width={phone() ? undefined : dialogWidth.lg}
        height={phone() ? "100%" : height()}
        // While a clone runs, only its Back ends it (and stops the clone).
        dismissible={!(step() === "clone" && cloning())}
        onClose={close}
      >
        <If when={step() === "add"}>
          <StartStep
            phone={phone()}
            value={value()}
            onHost={(machine) => {
              value.set(machine);
              failure.set(undefined);
            }}
            connect={connect}
            choice={choice()}
            keeps={keeps()}
            ready={ready()}
            remote={remote()}
            busy={busy()}
            failure={failure()}
            active={active()}
            onWay={go}
          />
        </If>
        <If when={step() === "browse"}>
          <View style={grow}>
            <FolderBrowser
              machineId={place()}
              phone={phone()}
              onPick={(folder) => void picked(folder)}
              onCancel={back}
            />
            <If when={host.can("projects.createGit")}>
              <View
                style={{
                  paddingHorizontal: space[16],
                  paddingBottom: space[12],
                }}
              >
                <CheckControl
                  size={icon.md}
                  checked={saveAsGit()}
                  label={uiText("apSaveAsGitProject")}
                  onChange={saveAsGit.set}
                />
              </View>
            </If>
          </View>
        </If>
        <If when={step() === "clone"}>
          <CloneStep
            layout={props.layout}
            machineId={place()}
            hostName={remote() ? choice()?.name : undefined}
            hasBack={props.way === undefined || fromStart()}
            onBack={back}
            registerLeave={(done) => {
              beforeLeave = done;
            }}
            onRunning={cloning.set}
            onPicking={picking.set}
            onCloned={(folder) =>
              void addFolder(folder, place(), uiText("apOpening"))
            }
          />
        </If>
        <If when={step() === "create"}>
          <CreateStep
            layout={props.layout}
            machineId={place()}
            hostName={remote() ? choice()?.name : undefined}
            hasBack={props.way === undefined || fromStart()}
            onBack={back}
            onPicking={picking.set}
            onCreated={props.onAdded}
          />
        </If>
        <If when={scan() && step() === "nested"}>
          {() => {
            const found = scan()!;
            return (
              <NestedStep
                phone={phone()}
                folder={found.folder}
                repositories={found.found.repositories}
                imported={importedPaths()}
                truncated={found.found.truncated}
                busy={busy()}
                failure={failure()}
                onBack={back}
                onOpenFolder={() => {
                  step.set("add");
                  plain.set({
                    folder: found.folder,
                    machineId: found.machineId,
                    looked: found.found.truncated
                      ? uiText("apLookedThreeDown")
                      : undefined,
                  });
                }}
                onImport={(paths) => void importThese(paths)}
              />
            );
          }}
        </If>
      </Modal>
      <If when={plain()}>
        {(asked) => (
          <OpenAsFolder
            phone={phone()}
            folder={asked().folder}
            remote={remote()}
            hostName={choice()?.name}
            looked={asked().looked}
            busy={busy() !== undefined}
            onClose={() => {
              plain.set(undefined);
            }}
            onOpen={() => {
              const one = asked();
              plain.set(undefined);
              void addFolder(one.folder, one.machineId, uiText("apOpening"));
            }}
          />
        )}
      </If>
    </>
  );
}

/** One way of the start step, as a card: an icon, its name and a line under it; the one the Enter key takes says so. Closed, it is drawn as it is and does nothing. */
function WayCard(props: {
  icon: IconName;
  title: string;
  detail: string;
  enter: boolean;
  closed?: boolean;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={props.title}
      accessibilityDescription={props.detail}
      accessibilityState={{ disabled: props.closed ?? false }}
      onPress={props.closed === true ? undefined : props.onPress}
      hoverStyle={
        props.closed === true ? undefined : { backgroundColor: c().selected }
      }
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        ...row,
        alignItems: "center",
        minHeight: cardHeight,
        paddingHorizontal: space[16],
        paddingVertical: space[12],
        gap: space[12],
        cursor: props.closed === true ? "default" : "pointer",
        backgroundColor: props.enter ? c().selected : undefined,
        opacity: props.closed === true ? opacity.disabled : 1,
      }}
    >
      <Icon name={props.icon} size={space[20]} tone="muted" />
      <View style={{ ...grow, minWidth: 0, gap: space[2] }}>
        <Label weight={weight.strong} lines={1}>
          {props.title}
        </Label>
        <Label variant="small" tone="muted" lines={2}>
          {props.detail}
        </Label>
      </View>
      <If when={props.enter}>
        <Label tone="muted">{keymap.label("enter")}</Label>
      </If>
    </View>
  );
}

/** What is being done, with its way to stop it. Drawn only once it is worth saying (DESIGN §12). */
function BusyBar(props: { busy: Busy }): JSX.Element {
  const c = colors();
  return (
    <View
      accessibilityState={{ busy: true }}
      style={{
        ...row,
        alignItems: "center",
        gap: space[8],
        minHeight: cardHeight,
        paddingHorizontal: space[16],
        paddingVertical: space[12],
        borderWidth: 1,
        borderColor: c().border,
      }}
    >
      <Spinner size={space[16]} tone="muted" />
      <Label variant="small" tone="mutedInk" lines={2} style={grow}>
        {props.busy.label}
      </Label>
      <If when={props.busy.stop}>
        {(stop) => (
          <Button
            label={uiText("apStop")}
            icon="stop"
            iconOnly
            tone="ghost"
            size={control.sm}
            onPress={stop()}
          />
        )}
      </If>
    </View>
  );
}

/** How the connection of the host chosen stands, while it is not up: what it is doing, or why it failed and what to do. */
function ConnectionPanel(props: {
  phone: boolean;
  host: SshHostView;
  connecting: boolean;
  onRetry: () => void;
}): JSX.Element {
  const c = colors();
  /** The connection is under way: the host says so, or this page started it and the host has not said so yet. */
  const underway = (): boolean => props.connecting || sshSettling(props.host);
  /** The panel says the host as it stood while the connection is too young to be said of (DESIGN §12), then as it is; the button is not to be pressed from the first moment. */
  const said = useSshSaid(() => props.host, underway);
  const status = () => sshStatus(said.host(), true);
  const notes = (): string[] => sshConnectionNotes(said.host());
  // A host never connected, or disconnected, is connected from here too: the panel is where the
  // person is told the host is not up.
  const retry = (): boolean =>
    status().verb === "connect" ||
    status().verb === "reconnect" ||
    status().verb === "retry" ||
    status().verb === "details";
  // A changed host key is read about in the Details, where the way to forget the old key is.
  const detailing = signal(false);
  return (
    <>
      <View
        style={{
          gap: space[4],
          padding: space[12],
          borderWidth: 1,
          borderColor: c().border,
          backgroundColor: c().surface,
        }}
      >
        <View style={{ ...row, alignItems: "center", gap: space[8] }}>
          <If when={status().tone}>
            {(tone) => (
              <StatusDot
                color={c()[tone()]}
                running={sshSettling(said.host())}
                failed={tone() === "red"}
              />
            )}
          </If>
          <Label variant="small" weight={weight.strong}>
            {status().word}
          </Label>
          <View style={grow} />
          <If when={said.saying()}>
            <Button
              label={uiText("sshConnecting")}
              tone="plain"
              size={control.sm}
              busy
              onPress={() => {}}
            />
          </If>
          <If when={retry() && !said.saying()}>
            <Button
              label={sshVerbLabel(status().verb)}
              tone="plain"
              size={control.sm}
              disabled={underway()}
              onPress={() => {
                status().verb === "details"
                  ? detailing.set(true)
                  : props.onRetry();
              }}
            />
          </If>
        </View>
        <If when={said.saying()}>
          <Label variant="small" tone="muted">
            {uiText("apConnectingHost", { name: props.host.name })}
          </Label>
          <Each of={notes()} key={(line) => line}>
            {(line) => (
              <Label variant="small" tone="muted">
                {line()}
              </Label>
            )}
          </Each>
        </If>
        <If when={!said.saying()}>
          <If when={said.host().connection?.failure}>
            {(why) => (
              <>
                <Label variant="small" tone="red">
                  {why().text}
                </Label>
                <Label variant="small" tone="muted">
                  {why().next}
                </Label>
                {/* A changed key: the command for the user's own file, here too. */}
                <If when={why().kind === "host-key" ? true : undefined}>
                  <ForgetKeyLine host={props.host} />
                </If>
              </>
            )}
          </If>
          <Label variant="small" tone="muted">
            {uiText("apConnectFirst", { name: props.host.name })}
          </Label>
        </If>
      </View>
      <If when={detailing()}>
        <SshDetailsDialog
          item={props.host}
          phone={props.phone}
          onClose={() => {
            detailing.set(false);
          }}
        />
      </If>
    </>
  );
}

/**
 * The start step (after orca's `AddRepoStartSteps`): the host the project goes on, the way
 * taken first as one card, and the two others under a caption; while a host that is not up is
 * being connected, how that goes, and the cards closed until it is.
 */
function StartStep(props: {
  phone: boolean;
  value: string | undefined;
  onHost: (machineId: string | undefined) => void;
  connect: ReturnType<typeof useHostConnect>;
  choice: HostChoice | undefined;
  keeps: boolean;
  ready: boolean;
  remote: boolean;
  busy: Busy | undefined;
  failure: ProjectFailure | undefined;
  active: number;
  onWay: (way: AddWay) => void;
}): JSX.Element {
  const c = colors();
  const ssh = (): SshHostView | undefined => props.choice?.ssh;
  /** The bar that says what is being done waits for `motion.reveal`, as any visible loading does (DESIGN §12); the cards are closed from the first moment. It goes as soon as the work ends: its words are of the present. */
  const saying = shownWhile(() => props.busy !== undefined);
  const bar = (): Busy | undefined => (saying() ? props.busy : undefined);
  const cards = (): { way: AddWay; detail: string }[] => [
    {
      way: "browse" as AddWay,
      detail: props.remote
        ? uiText("apBrowseDetailHost")
        : uiText("apBrowseDetail"),
    },
    { way: "clone" as AddWay, detail: uiText("apCloneDetail") },
    { way: "create" as AddWay, detail: uiText("apCreateDetail") },
  ];
  const closed = (): boolean => props.busy !== undefined || !props.ready;
  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <View
        style={{
          paddingHorizontal: space[16],
          paddingTop: space[12],
          paddingBottom: space[16],
          gap: space[12],
        }}
      >
        <View style={{ ...row, alignItems: "center", gap: space[8] }}>
          <Label variant="small" tone="muted">
            {uiText("sshHostLabel")}
          </Label>
          <HostSelector
            layout={props.phone ? "phone" : "desktop"}
            value={props.value}
            onChange={props.onHost}
            // How the connection goes is drawn here, under the picker, not in a toast.
            onSettled={() => {}}
          />
        </View>
        <If when={ssh() && !props.ready && props.keeps ? ssh() : undefined}>
          {(one) => (
            <ConnectionPanel
              phone={props.phone}
              host={one()}
              connecting={props.connect.connecting(one())}
              onRetry={() => void props.connect.connect(one())}
            />
          )}
        </If>
        <View style={{ borderWidth: 1, borderColor: c().border }}>
          <WayCard
            icon={wayIcon("browse")}
            title={wayTitle("browse")}
            detail={cards()[0]!.detail}
            // The Enter key's mark is for keyboards: a phone has none, so no card is the one.
            enter={props.active === 0 && !closed() && !props.phone}
            closed={closed()}
            onPress={() => {
              props.onWay("browse");
            }}
          />
        </View>
        <Caption text={uiText("apOtherWays")} />
        <View style={{ borderWidth: 1, borderColor: c().border }}>
          <WayCard
            icon={wayIcon("clone")}
            title={wayTitle("clone")}
            detail={cards()[1]!.detail}
            enter={props.active === 1 && !closed() && !props.phone}
            closed={closed()}
            onPress={() => {
              props.onWay("clone");
            }}
          />
          <View style={{ height: 1, backgroundColor: c().border }} />
          <WayCard
            icon={wayIcon("create")}
            title={wayTitle("create")}
            detail={cards()[2]!.detail}
            enter={props.active === 2 && !closed() && !props.phone}
            closed={closed()}
            onPress={() => {
              props.onWay("create");
            }}
          />
        </View>
        <If when={props.remote && props.ready}>
          <Label variant="small" tone="muted">
            {uiText("apManyRepos")}
          </Label>
        </If>
        <If when={bar()}>{(busy) => <BusyBar busy={busy()} />}</If>
        <If when={props.failure}>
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
  );
}

/**
 * The repositories found in a folder (orca's `AddRepoNestedImportStep`), each to be a project
 * of its own; all are chosen by default. With none chosen the folder itself can be opened as
 * it is. Nothing is grouped: a group is made of projects later, from the project's page.
 */
function NestedStep(props: {
  phone: boolean;
  folder: PlaceRef;
  repositories: { path: string; name: string }[];
  imported: string[];
  truncated: boolean;
  busy: Busy | undefined;
  failure: ProjectFailure | undefined;
  onBack: () => void;
  onOpenFolder: () => void;
  onImport: (paths: string[]) => void;
}): JSX.Element {
  const c = colors();
  /** The repositories not chosen; all are until one is put away. */
  const unticked = signal<string[]>([]);
  /** The bar that says what is being done waits for `motion.reveal` (DESIGN §12), as on the start. */
  const saying = shownWhile(() => props.busy !== undefined);
  const bar = (): Busy | undefined => (saying() ? props.busy : undefined);
  const isImported = (path: string): boolean => props.imported.includes(path);
  const pending = (): { path: string; name: string }[] =>
    props.repositories.filter((one) => !isImported(one.path));
  const chosen = (): { path: string; name: string }[] =>
    pending().filter((one) => !unticked().includes(one.path));
  const all = (): boolean =>
    pending().length > 0 && chosen().length === pending().length;
  const none = (): boolean => chosen().length === 0;
  const tick = (path: string, on: boolean): void => {
    if (isImported(path)) {
      return;
    }
    unticked.update((now) =>
      on ? now.filter((one) => one !== path) : [...now, path],
    );
  };
  return (
    <>
      <SmoothScroll style={grow} scrollbar={false}>
        <View
          style={{
            paddingHorizontal: space[16],
            paddingTop: space[12],
            paddingBottom: space[12],
            gap: space[12],
          }}
        >
          <Label variant="small" tone="mutedInk">
            {uiText(
              props.repositories.length === 1
                ? "apNestedFoundOne"
                : "apNestedFound",
              { count: props.repositories.length, path: props.folder.display },
            )}
          </Label>
          <View style={{ borderWidth: 1, borderColor: c().border }}>
            <View
              style={{
                ...row,
                alignItems: "center",
                minHeight: control.lg,
                paddingHorizontal: space[12],
                backgroundColor: c().surface,
              }}
            >
              <CheckControl
                label={uiText("apSelectAll")}
                checked={all()}
                disabled={pending().length === 0}
                size={control.md}
                onChange={(on) => {
                  unticked.set(on ? [] : pending().map((one) => one.path));
                }}
              />
              <Label variant="small" style={grow}>
                {uiText("apSelectAll")}
              </Label>
              <Label variant="caption" tone="muted">
                {uiText("apSelectedCount", {
                  chosen: chosen().length,
                  count: pending().length || props.repositories.length,
                })}
              </Label>
            </View>
            <SmoothScroll
              style={{ height: nestedListHeight }}
              scrollbar={false}
            >
              <Each of={props.repositories} key={(one) => one.path}>
                {(one) => {
                  const done = (): boolean => isImported(one().path);
                  return (
                    <View
                      style={{
                        ...row,
                        alignItems: "center",
                        minHeight: control.lg,
                        paddingHorizontal: space[12],
                        borderBottomWidth: 1,
                        borderColor: c().border,
                      }}
                    >
                      <CheckControl
                        label={one().name}
                        checked={!done() && !unticked().includes(one().path)}
                        disabled={done()}
                        size={control.md}
                        onChange={(on) => {
                          tick(one().path, on);
                        }}
                      />
                      <View
                        style={{
                          width: space[20],
                          height: space[20],
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Icon name="gitBranch" size={space[16]} tone="muted" />
                      </View>
                      <Label
                        variant="small"
                        tone={done() ? "muted" : undefined}
                        lines={1}
                        style={grow}
                      >
                        {one().name}
                      </Label>
                      <If when={done()}>
                        <Label variant="caption" tone="muted">
                          {uiText("apAdded")}
                        </Label>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </SmoothScroll>
          </View>
          <If when={props.imported.length > 0}>
            <Label variant="small" tone="muted">
              {props.imported.length === 1
                ? uiText("apImportedOne")
                : uiText("apImported", { count: props.imported.length })}
            </Label>
          </If>
          <If when={props.truncated}>
            <Label variant="small" tone="muted">
              {uiText("apLookedThreeDown")}
            </Label>
          </If>
          <If when={none() && props.imported.length === 0}>
            <Label variant="small" tone="muted">
              {uiText("apNestedNone")}
            </Label>
          </If>
          <If when={bar()}>{(busy) => <BusyBar busy={busy()} />}</If>
          <If when={props.failure}>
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
          ...row,
          justifyContent: "flex-end",
          alignItems: "center",
          flexWrap: "wrap",
          gap: space[8],
          paddingHorizontal: space[16],
          paddingVertical: space[12],
          borderTopWidth: 1,
          borderColor: c().border,
        }}
      >
        <Button
          label={uiText("back")}
          tone="ghost"
          disabled={props.busy !== undefined}
          onPress={props.onBack}
        />
        <View style={grow} />
        <If when={none() && props.imported.length === 0}>
          <Button
            label={uiText("apOpenAsFolder")}
            disabled={props.busy !== undefined}
            onPress={props.onOpenFolder}
          />
        </If>
        <Button
          label={uiText("apImportSeparately")}
          tone="primary"
          disabled={none() || props.busy !== undefined}
          busy={props.busy !== undefined}
          onPress={() => {
            props.onImport(chosen().map((one) => one.path));
          }}
        />
      </View>
    </>
  );
}

/**
 * A folder that is no repository (orca's `NonGitFolderDialog`): added as it is, after saying
 * so. It has no close of its own and the backdrop does not dismiss it: one of its two buttons.
 */
function OpenAsFolder(props: {
  phone: boolean;
  folder: PlaceRef;
  remote: boolean;
  hostName: string | undefined;
  looked: string | undefined;
  busy: boolean;
  onClose: () => void;
  onOpen: () => void;
}): JSX.Element {
  const c = colors();
  return (
    <Modal
      title={uiText("apFolderTitle")}
      phone={props.phone}
      sheet={props.phone}
      overPhoneNavigation={props.phone}
      compact={!props.phone}
      width={props.phone ? undefined : dialogWidth.sm}
      dismissible={false}
      modalFocus
      onClose={props.onClose}
    >
      <View style={{ gap: space[12] }}>
        <Label variant="small" tone="mutedInk">
          {uiText("apFolderBody")}
        </Label>
        <Label variant="small" tone="muted">
          {uiText(props.remote ? "apCheckedHost" : "apCheckedHere", {
            name: props.hostName ?? "",
          })}
        </Label>
        <If when={props.looked}>
          {(line) => (
            <Label variant="small" tone="muted">
              {line()}
            </Label>
          )}
        </If>
        <View
          style={{
            padding: space[12],
            borderWidth: 1,
            borderColor: c().border,
            backgroundColor: c().surface,
          }}
        >
          <Label variant="small" mono lines={2}>
            {props.folder.display}
          </Label>
        </View>
        <View
          style={{
            ...row,
            justifyContent: "flex-end",
            alignItems: "center",
            flexWrap: "wrap",
            gap: space[8],
            paddingTop: space[4],
          }}
        >
          <Button
            label={uiText("cancel")}
            exit
            tone="ghost"
            disabled={props.busy}
            onPress={props.onClose}
          />
          <Button
            label={uiText("apOpenAsFolder")}
            tone="primary"
            busy={props.busy}
            onPress={props.onOpen}
          />
        </View>
      </View>
    </Modal>
  );
}
