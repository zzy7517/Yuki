/**
 * The interactive terminal of a workspace, in the workspace panel's own tab.
 *
 * Nothing starts until this tab is open. The program is the binding's, not this view's: leaving
 * the tab, closing the app or losing the connection leaves it running, and coming back lists the
 * binding's terminals and attaches to one, drawing what it kept. Keys go straight to the one
 * PTY (`terminalInput`); there is no command to submit. The view is nsh's `Terminal`, which owns
 * the emulation, the scrollback and the keyboard; this view only moves bytes and size between it
 * and the host.
 *
 * Shown only where the host declared the terminal ops (`host.can`), which it does only when the
 * machine can open a PTY. A terminal that ended — the shell exited, the SSH connection dropped —
 * says so and offers to open a fresh one; an SSH terminal is a session of its own and does not
 * survive its connection.
 */
import type {
  WorkspaceTarget,
  WorkspaceTerminalData,
  WorkspaceTerminalInfo,
} from "@eta/client-contracts";
import { WireError } from "@eta/client-contracts/wire";
import type { TerminalRef } from "nsh/base";
import { cleanup, effect, signal, untracked, View } from "nsh";
import { Terminal } from "nsh/base";
import {
  Button,
  colors,
  Fonts,
  grow,
  Label,
  monoFontFamily,
  row,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { logProblem, problemText } from "../../services/problem-text";
import { follow, useHost } from "../../services/host";
import {
  isReplayAnswer,
  isTerminalData,
  pickOpenTerminal,
  shownTerminals,
  sizeParams,
  unseenSlice,
  type TerminalEnded,
} from "./terminal-session";

/** The binding's key for the remembered terminal: the target exactly as the host reads it. */
function bindingKey(target: WorkspaceTarget): string {
  return JSON.stringify(target);
}

export function WorkspaceTerminal(props: {
  target: WorkspaceTarget;
  onOpenCenter?: ((terminalId: string) => void) | undefined;
}) {
  const host = useHost();
  const supported = () => host.can("taskWorkspace.terminalOpen");
  const online = () => host.state().status === "open";
  return (
    <View style={grow}>
      <If
        when={supported()}
        else={
          <EmptyState
            size="page"
            width="narrow"
            status="empty"
            loading={null}
            error={null}
            empty={{
              title: uiText("terminalUnsupported"),
              description: uiText("terminalUnsupportedDetail"),
            }}
          />
        }
      >
        <If
          when={online()}
          else={
            <EmptyState
              size="page"
              width="narrow"
              status="empty"
              loading={null}
              error={null}
              empty={{
                title: uiText("terminalOffline"),
                description: uiText("terminalOfflineDetail"),
              }}
            />
          }
        >
          <Shell target={props.target} onOpenCenter={props.onOpenCenter} />
        </If>
      </If>
    </View>
  );
}

function Shell(props: {
  target: WorkspaceTarget;
  onOpenCenter?: ((terminalId: string) => void) | undefined;
}) {
  const host = useHost();
  const fonts = Fonts();
  const c = colors();
  const terminalId = signal<string | undefined>(undefined);
  const problem = signal("");
  const ended = signal<TerminalEnded | undefined>(undefined);
  /** Bumped to start over: `fresh` opens a new program instead of finding one. */
  const attempt = signal({ fresh: false });
  const title = signal("");
  let term: TerminalRef | undefined;
  /** Keys typed before there was a program to send them to. */
  let pending = "";
  let cols = 0;
  let rows = 0;
  /** How far into the program's output the screen has drawn (`end`). */
  let shown = 0;
  /** Events that came while an attach was on its way, drawn after what it brings. */
  let held: WorkspaceTerminalData[] | undefined;
  /** Each attach has a number; an answer to an older one is dropped. */
  let attaches = 0;
  /** Until when the emulator's answers are to kept output drawn again, not to the program. */
  let replayedAt = Number.NEGATIVE_INFINITY;

  const draw = (data: WorkspaceTerminalData) => {
    const sliced = unseenSlice(data, shown);
    if (!sliced) return;
    term?.write(sliced.text);
    shown = sliced.nextShown;
  };

  /** Draw the terminal again from what it kept, then whatever came meanwhile. */
  const attach = (id: string) => {
    const mine = ++attaches;
    held ??= [];
    void host
      .call("taskWorkspace", "terminalAttach", {
        ...props.target,
        terminalId: id,
      })
      .then((replay) => {
        if (mine !== attaches || untracked(terminalId) !== id) return;
        const waiting = held ?? [];
        held = undefined;
        term?.reset();
        title.set("");
        shown = 0;
        replayedAt = Date.now();
        draw({ text: replay.text, end: replay.end });
        for (const data of waiting) draw(data);
        ended.set(
          replay.open ? undefined : { reason: "exit", code: replay.code },
        );
      })
      .catch((error: unknown) => {
        if (mine !== attaches || untracked(terminalId) !== id) return;
        held = undefined;
        const refused =
          error instanceof WireError ? error.problem?.code : undefined;
        if (refused === "no_terminal") {
          // The host started again since, or the terminal ended: the program is gone, and the
          // screen shows what it was.
          if (shownTerminals.get(bindingKey(props.target)) === id) {
            shownTerminals.delete(bindingKey(props.target));
          }
          ended.set({ reason: "gone" });
          return;
        }
        // Anything else — a disconnect, a wait that ran out — is a problem to show, not a
        // program that is gone; the reconnect path attaches again on its own.
        logProblem(error);
        problem.set(problemText(error));
      });
  };

  // The listener is registered before `follow` subscribes: a subscribe replays the target's
  // recent events, and they are dropped by `end` like any other already drawn.
  effect(() => {
    const id = terminalId();
    if (id === undefined) return;
    return host.onEvent(`taskWorkspace.terminals.${id}`, (event) => {
      if (event.name === "data") {
        if (!isTerminalData(event.data)) return;
        if (held !== undefined) held.push(event.data);
        else draw(event.data);
      } else if (event.name === "exit") {
        const code = (event.data as { code?: number | null } | null)?.code;
        ended.set({ reason: "exit", code: code ?? null });
      }
    });
  });
  follow(() => {
    const id = terminalId();
    return id === undefined ? undefined : `taskWorkspace.terminals.${id}`;
  });

  // Back from a lost connection: the events of the gap are gone, what the program kept is not.
  let wasOpen = untracked(() => host.state().status === "open");
  effect(() => {
    const open = host.state().status === "open";
    const back = open && !wasOpen;
    wasOpen = open;
    const id = untracked(terminalId);
    if (back && id !== undefined) untracked(() => attach(id));
  });

  effect(() => {
    const { fresh } = attempt();
    const target = props.target;
    const key = bindingKey(target);
    let alive = true;
    cleanup(() => {
      // Leaving the tab leaves the program running; only this view of it goes.
      alive = false;
      attaches += 1;
      held = undefined;
      terminalId.set(undefined);
    });
    pending = "";
    problem.set("");
    ended.set(undefined);
    const size = sizeParams(cols, rows);
    const find = async (): Promise<string> => {
      const known = fresh ? undefined : shownTerminals.get(key);
      if (known !== undefined) return known;
      if (!fresh) {
        const { terminals } = await host.call(
          "taskWorkspace",
          "terminalList",
          target,
        );
        const running = pickOpenTerminal(terminals);
        if (running !== undefined) return running;
      }
      const opened = await host.call("taskWorkspace", "terminalOpen", {
        ...target,
        ...size,
      });
      return opened.terminalId;
    };
    // Untracked, as every kick-off in an effect here is (`workspace-state.ts`): the call
    // chain reads the host's own state, and tracked, a host that answers through signals
    // would re-run this effect on its own answer, forever.
    void untracked(find)
      .then((id) => {
        if (!alive) return;
        shownTerminals.set(key, id);
        term?.reset();
        shown = 0;
        terminalId.set(id);
        attach(id);
        term?.focus();
        const queued = pending;
        pending = "";
        if (queued !== "") {
          void host.call("taskWorkspace", "terminalInput", {
            ...target,
            terminalId: id,
            data: queued,
          });
        }
        if (cols >= 1 && rows >= 1) {
          // A new program has none of the old one's sizes: reset, then send what the panel has.
          sentCols = 0;
          sentRows = 0;
          pushResize(id);
        }
      })
      .catch((error: unknown) => {
        if (!alive) return;
        // In the user's words, never the raw message (#378); the raw text stays in the console.
        logProblem(error);
        problem.set(problemText(error));
      });
  });

  function send(data: string) {
    if (untracked(ended) !== undefined) return;
    if (isReplayAnswer(data, replayedAt)) return;
    const id = untracked(terminalId);
    if (id === undefined) {
      pending += data;
      return;
    }
    void host.call("taskWorkspace", "terminalInput", {
      ...props.target,
      terminalId: id,
      data,
    });
  }

  /**
   * Resize calls are debounced (100 ms, trailing edge): dragging the panel's edge reports a
   * size per frame, and the program only needs the size one settles on. A size already sent
   * for this terminal is not sent again — the emulator's first report usually repeats the
   * size the open just sent.
   */
  let sentCols = 0;
  let sentRows = 0;
  const pushResize = (id: string) => {
    if (cols < 1 || rows < 1) return;
    if (cols === sentCols && rows === sentRows) return;
    sentCols = cols;
    sentRows = rows;
    void host.call("taskWorkspace", "terminalResize", {
      ...props.target,
      terminalId: id,
      cols,
      rows,
    });
  };
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  function resize(nextCols: number, nextRows: number) {
    if (nextCols < 1 || nextRows < 1) return;
    cols = nextCols;
    rows = nextRows;
    if (resizeTimer !== undefined) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      const id = untracked(terminalId);
      if (id === undefined || untracked(ended) !== undefined) return;
      pushResize(id);
    }, 100);
  }
  cleanup(() => {
    if (resizeTimer !== undefined) clearTimeout(resizeTimer);
  });

  const endedText = () => {
    const end = ended();
    if (end === undefined) return "";
    if (end.reason === "gone") return uiText("terminalGone");
    return end.code === null
      ? uiText("terminalExitedPlain")
      : uiText("terminalExited", { code: end.code });
  };

  return (
    <View style={grow}>
      <If
        when={problem()}
        else={
          <View style={grow}>
            <If when={title() || (props.onOpenCenter && terminalId())}>
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  gap: space[8],
                  paddingHorizontal: space[12],
                  paddingTop: space[8],
                }}
              >
                <Label
                  variant="small"
                  tone="muted"
                  lines={1}
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {title()}
                </Label>
                <If when={props.onOpenCenter && terminalId()}>
                  <Button
                    label={uiText("centerOpenInTab")}
                    tooltip={uiText("centerOpenInTab")}
                    icon="external"
                    iconOnly
                    tone="ghost"
                    size={control.sm}
                    iconSize={icon.sm}
                    iconTestID="terminal-open-in-center"
                    onPress={() => {
                      const id = terminalId();
                      if (id) props.onOpenCenter?.(id);
                    }}
                  />
                </If>
              </View>
            </If>
            {/* Room around the text, as the file list has: the cells do not touch the edge. */}
            <View
              style={{
                ...grow,
                minHeight: 0,
                paddingHorizontal: space[12],
                paddingTop: space[8],
              }}
            >
              <Terminal
                ref={(node) => {
                  term = node ?? undefined;
                }}
                testID="workspace-terminal"
                fontFamily={monoFontFamily(fonts())}
                accessibilityLabel={uiText("terminalLabel")}
                scrollback={5000}
                cursorStyle={{ backgroundColor: c().ink }}
                onData={({ data }) => send(data)}
                onTitleChange={({ title: next }) => title.set(next)}
                onResize={({ cols: nextCols, rows: nextRows }) =>
                  resize(nextCols, nextRows)
                }
                style={grow}
              />
            </View>
            <If when={ended()}>
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space[8],
                  paddingHorizontal: space[12],
                  paddingVertical: space[8],
                  borderTopWidth: 1,
                  borderColor: c().border,
                }}
              >
                <Label variant="small" tone="muted">
                  {endedText()}
                </Label>
                <Button
                  label={uiText("terminalReopen")}
                  tone="ghost"
                  onPress={() => attempt.set({ fresh: true })}
                />
              </View>
            </If>
          </View>
        }
      >
        <EmptyState
          size="page"
          width="narrow"
          status="error"
          loading={null}
          error={{
            title: uiText("terminalFailed"),
            description: problem(),
            retry: () => attempt.set({ fresh: false }),
          }}
          empty={{ title: uiText("terminalFailed") }}
        />
      </If>
    </View>
  );
}
