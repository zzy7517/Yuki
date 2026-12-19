import type {
  SshHostResults,
  SshHostView,
  SshRemoteSession,
} from "@eta/client-contracts";
import { cleanup, effect, signal, View } from "nsh";
import {
  Button,
  colors,
  dialogWidth,
  Label,
  Modal,
  row,
} from "../../../components";
import { ListSkeleton } from "../../../components/loading-skeleton";
import { control, space, weight } from "../../../components/tokens";
import { formatLocale, uiText } from "../../../i18n";
import { clock, useHost } from "../../../services/host";
import { machineRefusal, runtimeName } from "../../../services/machine-refusal";
import { problemText } from "../../../services/problem-text";
import { sshUp } from "../../../services/ssh-hosts";
import {
  Callout,
  CodeBlock,
  Descriptions,
  dotSize,
  StatusDot,
} from "../../../ui";
import { RustAccelerationPanel } from "../rust-acceleration-panel";

/** Recent lines visible before expanding the full log. */
const logPreviewLines = 8;
/**
 * The program's build as a fact says it: a digest is named by its first characters, as the
 * host's log names it; anything else (a version) as it is.
 */
const shortDigest = (value: string | undefined): string | undefined =>
  value && /^[0-9a-f]{40,}$/.test(value) ? value.slice(0, 7) : value;

/** When a session started: the time alone for today, the day before it for any other. */
function startedAt(at: number): string {
  const date = new Date(at);
  const time = clock(at);
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString(formatLocale(), { month: "short", day: "numeric" })} ${time}`;
}

/**
 * A session the remote program has on the computer: whose it is and what it is for where the host
 * says (else what runs in it), in which folder, since when, and whether it still does; one still
 * running can be ended from here. A task's is asked about first: what runs in it is the task's
 * run, which the ending interrupts.
 */
function SessionRow(props: {
  item: SshRemoteSession;
  /** Whose it is and what it is for, where the host's record says; a session it does not know has none. */
  named?: { agent: string; what: string | undefined } | undefined;
  canStop: boolean;
  /** The ending is being asked about: said under the row, with the way out. */
  asking: boolean;
  /** What is said in asking: the task whose run the ending interrupts. */
  interrupting: string | undefined;
  stopping: boolean;
  /** End, on the row: a task's session is asked about, any other is ended. */
  onStop: () => void;
  /** End, once it is asked about: the session is ended. */
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const c = colors();
  const live = (): boolean => props.item.live;
  return (
    <View style={{ gap: space[2] }}>
      <View style={{ ...row, alignItems: "center", gap: space[8] }}>
        <StatusDot color={live() ? c().green : c().muted} />
        <If
          when={props.named}
          else={
            <Label
              variant="small"
              tone="mutedInk"
              weight={weight.strong}
              lines={1}
              style={{ flexShrink: 1 }}
            >
              {runtimeName(props.item.runtimeId)}
            </Label>
          }
        >
          {(named) => (
            <>
              <Label
                variant="small"
                tone="mutedInk"
                weight={weight.strong}
                lines={1}
              >
                {named().agent}
              </Label>
              <If when={named().what}>
                {(what) => (
                  <>
                    <Label variant="small" tone="faint" lines={1}>
                      ·
                    </Label>
                    <Label
                      variant="small"
                      tone="mutedInk"
                      lines={1}
                      style={{ flexShrink: 1 }}
                    >
                      {what()}
                    </Label>
                  </>
                )}
              </If>
            </>
          )}
        </If>
        <Label variant="small" tone="muted">
          {live() ? uiText("sshSessionRunning") : uiText("sshSessionEnded")}
        </Label>
        <View style={{ flex: 1 }} />
        <If when={live() && props.canStop && !props.asking}>
          <Button
            label={uiText("sshSessionStop")}
            tone="ghost"
            size={control.sm}
            busy={props.stopping}
            onPress={props.onStop}
          />
        </If>
      </View>
      {/* When it started, then what runs in it where the row is named by whose it is, then where it
          works: the folder is what gives way on a narrow screen. */}
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          paddingLeft: dotSize + space[8],
        }}
      >
        <Label variant="small" tone="muted">
          {uiText("sshSessionStarted", {
            time: startedAt(props.item.startedAt),
          })}
        </Label>
        <If when={props.named}>
          <Label variant="small" tone="muted" lines={1}>
            {`· ${runtimeName(props.item.runtimeId)}`}
          </Label>
        </If>
        <Label variant="caption" mono tone="muted" lines={1}>
          {where(props.item.cwd)}
        </Label>
      </View>
      <If when={props.asking}>
        <View
          style={{
            ...row,
            alignItems: "center",
            gap: space[8],
            paddingLeft: dotSize + space[8],
            paddingTop: space[4],
          }}
        >
          <Label variant="small" tone="muted" style={{ flex: 1 }}>
            {props.interrupting}
          </Label>
          <Button
            label={uiText("cancel")}
            exit
            tone="ghost"
            size={control.sm}
            onPress={props.onCancel}
          />
          <Button
            label={uiText("sshSessionStop")}
            tone="danger"
            size={control.sm}
            busy={props.stopping}
            onPress={props.onConfirm}
          />
        </View>
      </If>
    </View>
  );
}

/**
 * Where a session works, as people tell sessions apart by it: a task's worktree is a long path
 * whose last part is the task; that last part is what is shown of it.
 */
const where = (cwd: string): string =>
  cwd.length > 40 ? `…/${cwd.slice(cwd.lastIndexOf("/") + 1)}` : cwd;

/** A machine's own name for its system, which it writes lowercase ("linux", "darwin"), as a name. */
const capitalized = (word: string): string =>
  word.charAt(0).toUpperCase() + word.slice(1);

/** What the system a host said it has is called, as people name the two usual ones. */
const systemOf = (os: string | null): string | undefined =>
  os === null
    ? undefined
    : os === "linux"
      ? "Linux"
      : os === "darwin"
        ? "macOS"
        : os;

/**
 * A host's Details (after orca's): what the program on the computer said of itself and of
 * the computer once connected, the sessions it has there (a running one can be ended from
 * here, where the host can end it), and the last of what the host kept of its dealings with
 * the host, to read when bringing it up failed.
 */
export function SshDetailsDialog(props: {
  item: SshHostView;
  phone: boolean;
  onClose: () => void;
}) {
  const host = useHost();
  const phone = (): boolean => props.phone;
  /** What the host kept: undefined while it is asked for, null when it is not this host's to give. */
  const kept = signal<SshHostResults["details"] | null | undefined>(undefined);
  const remote = () =>
    kept()?.host.connection?.remote ?? props.item.connection?.remote;
  const info = (): SshHostView => kept()?.host ?? props.item;
  const log = (): string => kept()?.log ?? "";
  /** The sessions the remote program has on the computer: undefined while asked for (or not this host's to give), null when it could not be asked. */
  const sessions = signal<SshRemoteSession[] | null | undefined>(undefined);
  /** The session being ended, if any; why the last ending failed, if it did. */
  const stopping = signal<string | undefined>(undefined);
  /** The task's session whose ending is being asked about, if any: the run in it is interrupted. */
  const asking = signal<string | undefined>(undefined);
  /** Whose a session is and what it is for, as the host's record of it says; nothing for one it does not know. */
  const named = (
    one: SshRemoteSession,
  ):
    | { agent: string; number: number | undefined; what: string | undefined }
    | undefined => {
    if (one.agentId === undefined) {
      return undefined;
    }
    const task =
      one.taskId === undefined || one.taskId === null
        ? undefined
        : host.tasks().find((it) => it.id === one.taskId);
    const group =
      task !== undefined ||
      one.conversationId === undefined ||
      one.conversationId === null
        ? undefined
        : host.conversation(one.conversationId)?.name;
    return {
      agent: host.agent(one.agentId)?.name ?? one.agentId,
      number: task?.number,
      what:
        task !== undefined
          ? uiText("sshSessionOfTask", {
              number: task.number,
              title: task.title,
            })
          : group,
    };
  };
  const stopFailure = signal<string | undefined>(undefined);
  /** Bumped to ask for the sessions again (a session the machine no longer has). */
  const askedAgain = signal(0);
  /** Whether the ended ones are listed under the running ones: they pile up on a machine used a while. */
  const showEnded = signal(false);
  const running = (): SshRemoteSession[] =>
    (sessions() ?? []).filter((one): boolean => one.live);
  // Newest first, so that one just ended is the first of them.
  const ended = (): SshRemoteSession[] =>
    (sessions() ?? [])
      .filter((one) => !one.live)
      .sort((a, b) => b.startedAt - a.startedAt);
  // Only a connected host can be asked, as a place on that computer is.
  const listsSessions = (): boolean =>
    host.can("sshHosts.sessions") && sshUp(props.item);
  let alive = true;
  cleanup(() => {
    alive = false;
  });
  effect(() => {
    if (!host.can("sshHosts.details")) {
      kept.set(null);
      return;
    }
    const id = props.item.id;
    let current = true;
    cleanup(() => {
      current = false;
    });
    host
      .call<SshHostResults["details"]>("sshHosts", "details", { hostId: id })
      .then(
        (value) => {
          if (current && alive) {
            kept.set(value);
          }
        },
        () => {
          if (current && alive) {
            kept.set(null);
          }
        },
      );
  });
  effect(() => {
    askedAgain();
    if (!listsSessions()) {
      sessions.set(undefined);
      stopFailure.set(undefined);
      return;
    }
    const id = props.item.id;
    let current = true;
    cleanup(() => {
      current = false;
    });
    // Not the failure of an ending: it stays said while the list is asked for again.
    sessions.set(undefined);
    host
      .call<SshHostResults["sessions"]>("sshHosts", "sessions", { hostId: id })
      .then(
        (value) => {
          if (current && alive) {
            sessions.set(value.sessions);
          }
        },
        () => {
          if (current && alive) {
            sessions.set(null);
          }
        },
      );
  });
  /**
   * End is pressed: a task's session is asked about first (its run is interrupted), any other is
   * ended at once.
   */
  function end(one: SshRemoteSession): void {
    if (stopping()) {
      return;
    }
    if (one.taskId === undefined || one.taskId === null) {
      void stop(one);
    } else {
      asking.set(one.sessionId);
    }
  }
  /** Ends a session there; it is then shown as ended, as the host will list it. */
  async function stop(one: SshRemoteSession): Promise<void> {
    if (stopping()) {
      return;
    }
    asking.set(undefined);
    stopping.set(one.sessionId);
    stopFailure.set(undefined);
    try {
      await host.call<SshHostResults["stopSession"]>(
        "sshHosts",
        "stopSession",
        {
          hostId: props.item.id,
          sessionId: one.sessionId,
        },
      );
      sessions.update(
        (all) =>
          all?.map((item) =>
            item.sessionId === one.sessionId ? { ...item, live: false } : item,
          ) ?? all,
      );
      // Seen as ended, where it went: the ended ones are listed from then on.
      showEnded.set(true);
    } catch (problem) {
      stopFailure.set(problemText(problem, host.names));
      // One the machine no longer has is gone from the list too: asked for again, as it stands.
      if (machineRefusal(problem)?.code === "unknown_session") {
        askedAgain.update((count) => count + 1);
      }
    } finally {
      stopping.set(undefined);
    }
  }
  return (
    <Modal
      title={uiText("sshDetailsTitle", { name: props.item.name })}
      phone={phone()}
      sheet={phone()}
      plainSheetHeader={phone()}
      overPhoneNavigation={phone()}
      compact={!phone()}
      width={phone() ? undefined : dialogWidth.lg}
      modalFocus={!phone()}
      onClose={props.onClose}
    >
      {/* Sized by what it holds: the facts, and the log up to its own bound (a dialog that
          always stood 440 tall would be mostly empty for a host with nothing in its log). */}
      <View>
        <View
          style={{
            padding: space[16],
            gap: space[12],
          }}
        >
          <Descriptions
            layout={phone() ? "vertical" : "horizontal"}
            items={[
              {
                label: uiText("sshDetailsSystem"),
                value: systemOf(info().os) ?? uiText("sshUnknown"),
              },
              {
                label: uiText("sshDetailsHome"),
                value: info().home ?? uiText("sshUnknown"),
              },
              {
                label: uiText("sshDetailsVersion"),
                value: shortDigest(remote()?.version) ?? uiText("sshUnknown"),
              },
              {
                label: uiText("sshDetailsNode"),
                value: remote()?.nodeVersion ?? uiText("sshUnknown"),
              },
              {
                label: uiText("sshDetailsArch"),
                value: remote()
                  ? [
                      capitalized(remote()!.platform),
                      remote()!.arch,
                      remote()!.libc,
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : uiText("sshUnknown"),
              },
            ]}
          />
          <If when={listsSessions()}>
            <Label variant="small" tone="muted" weight={weight.strong}>
              {uiText("sshDetailsSessions")}
            </Label>
            <If when={sessions() === undefined}>
              <ListSkeleton label={uiText("sshDetailsSessions")} />
            </If>
            <If when={sessions() === null}>
              <Label variant="small" tone="muted">
                {uiText("sshSessionsUnavailable")}
              </Label>
            </If>
            <If when={sessions()?.length === 0 ? true : undefined}>
              <Label variant="small" tone="muted">
                {uiText("sshSessionsNone")}
              </Label>
            </If>
            <Each of={running()} key={(one) => one.sessionId}>
              {(one) => (
                <SessionRow
                  item={one()}
                  named={named(one())}
                  canStop={host.can("sshHosts.stopSession")}
                  asking={asking() === one().sessionId}
                  interrupting={
                    one().taskId === undefined || one().taskId === null
                      ? undefined
                      : uiText("sshSessionInterrupts", {
                          number: named(one())?.number,
                        })
                  }
                  stopping={stopping() === one().sessionId}
                  onStop={() => end(one())}
                  onConfirm={() => void stop(one())}
                  onCancel={() => asking.set(undefined)}
                />
              )}
            </Each>
            <If when={ended().length > 0 ? true : undefined}>
              <Button
                label={uiText(
                  showEnded() ? "sshSessionsHideEnded" : "sshSessionsShowEnded",
                  { count: ended().length },
                )}
                tone="ghost"
                size={control.sm}
                style={{ alignSelf: "flex-start" }}
                onPress={() => showEnded.set(!showEnded())}
              />
            </If>
            <If when={showEnded() ? true : undefined}>
              <Each of={ended()} key={(one) => one.sessionId}>
                {(one) => (
                  <SessionRow
                    item={one()}
                    named={named(one())}
                    canStop={false}
                    asking={false}
                    interrupting={undefined}
                    stopping={false}
                    onStop={() => {}}
                    onConfirm={() => {}}
                    onCancel={() => {}}
                  />
                )}
              </Each>
            </If>
            <If when={stopFailure()}>
              {(text) => (
                <Callout
                  tone="danger"
                  inline
                  title={uiText("sshSessionStopFailed")}
                  description={text()}
                />
              )}
            </If>
          </If>
          <If when={kept() === undefined}>
            <ListSkeleton label={uiText("sshDetailsLog")} />
          </If>
          <If when={kept() !== undefined}>
            <If
              when={log().trim() !== ""}
              else={
                <>
                  <Label variant="small" tone="muted" weight={weight.medium}>
                    {uiText("sshDetailsLog")}
                  </Label>
                  <If
                    when={kept() === null}
                    else={
                      <Label variant="small" tone="muted">
                        {uiText("sshDetailsNoLog")}
                      </Label>
                    }
                  >
                    <Callout
                      tone="neutral"
                      inline
                      title={uiText("loadFailedUnsupported")}
                    />
                  </If>
                </>
              }
            >
              <CodeBlock
                title={uiText("sshDetailsLog")}
                code={log()}
                copyLabel={uiText("sshCopyLog")}
                tailLines={logPreviewLines}
              />
            </If>
          </If>
        </View>
        <RustAccelerationPanel
          machineId={props.item.machineId}
          machineName={props.item.name}
          online={sshUp(props.item)}
          phone={phone()}
        />
      </View>
    </Modal>
  );
}
