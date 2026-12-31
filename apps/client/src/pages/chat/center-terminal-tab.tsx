/**
 * A single interactive terminal mounted inside the central tab strip.
 *
 * Bound to one concrete `terminalId`: attaches with replay deduplication (`unseenSlice`),
 * suppresses emulator auto-answers during replay (`isReplayAnswer`), debounces resize, and
 * automatically re-attaches after a dropped host connection. Only an explicit close ends the host process.
 */
import {
  Button,
  Terminal,
  colors,
  Fonts,
  grow,
  Label,
  monoFontFamily,
  row,
  control,
  space,
} from "../../ui";
import type { WorkspaceTerminalData } from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { cleanup, effect, signal, untracked, View, type JSX } from "nsh";
import type { TerminalRef } from "nsh/base";

import { EmptyState } from "../../components/empty-state";

import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { logProblem, problemText } from "../../services/problem-text";
import {
  type CenterTabsController,
  type CenterTerminalTab,
} from "./center-tabs-state";
import {
  isReplayAnswer,
  isTerminalData,
  sizeParams,
  unseenSlice,
  type TerminalEnded,
} from "./terminal-session";

export function CenterTerminalTabView(props: {
  tab: CenterTerminalTab;
  controller: CenterTabsController;
  active: () => boolean;
}): JSX.Element {
  const host = useHost();
  const fonts = Fonts();
  const c = colors();
  const terminalId = props.tab.terminalId;
  const problem = signal("");
  const ended = signal<TerminalEnded | undefined>();
  const reopening = signal(false);

  let term: TerminalRef | undefined;
  let cols = 0;
  let rows = 0;
  let sentCols = 0;
  let sentRows = 0;
  let shown = 0;
  let held: WorkspaceTerminalData[] | undefined;
  let attaches = 0;
  let replayedAt = Number.NEGATIVE_INFINITY;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;

  const online = (): boolean => host.state().status === "open";
  const supported = (): boolean => host.can("taskWorkspace.terminalAttach");

  const draw = (data: WorkspaceTerminalData): void => {
    const sliced = unseenSlice(data, shown);
    if (!sliced) {
      return;
    }
    term?.write(sliced.text);
    shown = sliced.nextShown;
  };

  const pushResize = (): void => {
    if (cols < 1 || rows < 1) {
      return;
    }
    if (cols === sentCols && rows === sentRows) {
      return;
    }
    sentCols = cols;
    sentRows = rows;
    void host.call("taskWorkspace", "terminalResize", {
      ...props.tab.target,
      terminalId,
      cols,
      rows,
    });
  };

  const attach = (): void => {
    const mine = ++attaches;
    held ??= [];
    problem.set("");
    void host
      .call("taskWorkspace", "terminalAttach", {
        ...props.tab.target,
        terminalId,
      })
      .then((replay) => {
        if (mine !== attaches) {
          return;
        }
        const waiting = held ?? [];
        held = undefined;
        term?.reset();
        shown = 0;
        replayedAt = Date.now();
        draw({ text: replay.text, end: replay.end });
        for (const chunk of waiting) {
          draw(chunk);
        }
        // An exit event can arrive before an earlier attach reply.
        if (!replay.open) {
          ended.set({ reason: "exit", code: replay.code });
        }
        if (!ended() && untracked(props.active) && cols >= 1 && rows >= 1) {
          sentCols = 0;
          sentRows = 0;
          pushResize();
        }
      })
      .catch((error: unknown) => {
        if (mine !== attaches) {
          return;
        }
        held = undefined;
        const refused =
          error instanceof WireError ? error.problem?.code : undefined;
        if (refused === "no_terminal") {
          ended.set({ reason: "gone" });
          return;
        }
        logProblem(error);
        problem.set(problemText(error));
      });
  };

  // Register listener before subscribing via `follow`.
  effect(() => {
    return host.onEvent(`taskWorkspace.terminals.${terminalId}`, (event) => {
      if (event.name === "data") {
        if (!isTerminalData(event.data)) {
          return;
        }
        if (held !== undefined) {
          held.push(event.data);
        } else {
          draw(event.data);
        }
      } else if (event.name === "exit") {
        const code = (event.data as { code?: number | null } | null)?.code;
        ended.set({ reason: "exit", code: code ?? null });
      }
    });
  });

  follow(() => `taskWorkspace.terminals.${terminalId}`);

  // The view is keyed by terminal id. Only attach once per live connection.
  let connected = false;
  effect(() => {
    const ready = online() && supported();
    if (ready && !connected) {
      untracked(() => {
        attach();
      });
    }
    connected = ready;
  });

  // Focus and sync resize when this tab becomes visible.
  effect(() => {
    if (!props.active() || !online() || !supported()) {
      return;
    }
    term?.focus();
    if (untracked(ended) === undefined && cols >= 1 && rows >= 1) {
      pushResize();
    }
  });

  function send(data: string): void {
    if (!online() || !supported() || untracked(ended) !== undefined) {
      return;
    }
    if (isReplayAnswer(data, replayedAt)) {
      return;
    }
    void host.call("taskWorkspace", "terminalInput", {
      ...props.tab.target,
      terminalId,
      data,
    });
  }

  function resize(nextCols: number, nextRows: number): void {
    if (nextCols < 1 || nextRows < 1) {
      return;
    }
    cols = nextCols;
    rows = nextRows;
    if (resizeTimer !== undefined) {
      clearTimeout(resizeTimer);
    }
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      if (
        !untracked(props.active) ||
        untracked(ended) !== undefined ||
        !untracked(online)
      ) {
        return;
      }
      pushResize();
    }, 100);
  }

  async function reopen(): Promise<void> {
    const { controller, tab } = props;
    const { terminalActions } = controller.record;
    if (terminalActions.has(tab.id)) {
      return;
    }
    terminalActions.set(tab.id, "reopening");
    reopening.set(true);
    problem.set("");
    const closeRequested = (): boolean =>
      terminalActions.get(tab.id) === "closeAfterReopen";
    try {
      const opened = await host.call("taskWorkspace", "terminalOpen", {
        ...tab.target,
        ...sizeParams(cols, rows),
      });
      // A close while terminalOpen was in flight belongs to the new PTY.
      // Mount its tab first so a failed close still has a retry target.
      const id = controller.openTerminal(
        {
          target: tab.target,
          terminalId: opened.terminalId,
          rootPath: tab.rootPath,
        },
        tab.id,
      );
      if (closeRequested()) {
        const next = controller.tabs().find((one) => one.id === id);
        if (next?.kind === "terminal") {
          void controller.closeTerminal(next);
        }
      }
    } catch (error) {
      logProblem(error);
      if (closeRequested()) {
        controller.remove(tab.id);
      } else {
        problem.set(problemText(error));
      }
    } finally {
      terminalActions.delete(tab.id);
      reopening.set(false);
    }
  }

  // An attach error alone does not mean the shell has exited.
  props.controller.hooks.terminalEnded.set(
    props.tab.id,
    () => ended() !== undefined,
  );
  cleanup(() => {
    attaches += 1;
    held = undefined;
    if (resizeTimer !== undefined) {
      clearTimeout(resizeTimer);
    }
    props.controller.hooks.terminalEnded.delete(props.tab.id);
  });

  const endedText = (): string => {
    const end = ended();
    if (end === undefined) {
      return "";
    }
    if (end.reason === "gone") {
      return uiText("terminalGone");
    }
    return end.code === null
      ? uiText("terminalExitedPlain")
      : uiText("terminalExited", { code: end.code });
  };

  return (
    <View
      testID={`center-terminal-view-${props.tab.terminalId}`}
      style={{ ...grow, minHeight: 0, backgroundColor: c().canvas }}
    >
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
          <If
            when={problem()}
            else={
              <View style={grow}>
                <View
                  style={{
                    ...grow,
                    minHeight: 0,
                    paddingHorizontal: space[12],
                    paddingTop: space[8],
                  }}
                >
                  <Terminal
                    variant="ghost"
                    ref={(node) => {
                      term = node ?? undefined;
                    }}
                    testID={`center-terminal-${props.tab.terminalId}`}
                    fontFamily={monoFontFamily(fonts())}
                    accessibilityLabel={uiText("terminalLabel")}
                    scrollback={5000}
                    cursorStyle={{ backgroundColor: c().ink }}
                    onData={({ data }) => {
                      send(data);
                    }}
                    onResize={({ cols: nextCols, rows: nextRows }) => {
                      resize(nextCols, nextRows);
                    }}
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
                    <View style={{ ...row, gap: space[8] }}>
                      <Button
                        label={uiText("centerFileCloseTab")}
                        tone="ghost"
                        size={control.md}
                        onPress={() =>
                          void props.controller.closeTerminal(props.tab)
                        }
                      />
                      <Button
                        label={uiText("terminalReopen")}
                        tone="plain"
                        size={control.md}
                        busy={reopening()}
                        onPress={() => void reopen()}
                      />
                    </View>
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
                retry: () => {
                  attach();
                },
              }}
              empty={{ title: uiText("terminalFailed") }}
            />
          </If>
        </If>
      </If>
    </View>
  );
}
