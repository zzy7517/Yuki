/**
 * A single interactive terminal mounted inside the central tab strip.
 *
 * Bound to one concrete `terminalId`: attaches with replay deduplication (`unseenSlice`),
 * suppresses emulator auto-answers during replay (`isReplayAnswer`), debounces resize, and
 * automatically re-attaches after a dropped host connection. Leaving the tab leaves the host
 * process running; closing only the tab keeps it running, while ending the terminal calls
 * `terminalClose` for this id alone.
 */
import type { WorkspaceTerminalData } from "@eta/client-contracts";
import { WireError } from "@eta/client-contracts/wire";
import { cleanup, effect, signal, untracked, View } from "nsh";
import { Terminal, type TerminalRef } from "nsh/base";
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
import { control, space } from "../../components/tokens";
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
  onCloseTab: () => void;
}) {
  const host = useHost();
  const fonts = Fonts();
  const c = colors();
  const terminalId = signal(props.tab.terminalId);
  const problem = signal("");
  const ended = signal<TerminalEnded | undefined>(undefined);
  const title = signal("");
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

  const online = () => host.state().status === "open";
  const supported = () => host.can("taskWorkspace.terminalAttach");

  const draw = (data: WorkspaceTerminalData) => {
    const sliced = unseenSlice(data, shown);
    if (!sliced) return;
    term?.write(sliced.text);
    shown = sliced.nextShown;
  };

  const pushResize = (id: string) => {
    if (cols < 1 || rows < 1) return;
    if (cols === sentCols && rows === sentRows) return;
    sentCols = cols;
    sentRows = rows;
    void host.call("taskWorkspace", "terminalResize", {
      ...props.tab.target,
      terminalId: id,
      cols,
      rows,
    });
  };

  const attach = (id: string) => {
    const mine = ++attaches;
    held ??= [];
    problem.set("");
    void host
      .call("taskWorkspace", "terminalAttach", {
        ...props.tab.target,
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
        for (const chunk of waiting) draw(chunk);
        ended.set(
          replay.open ? undefined : { reason: "exit", code: replay.code },
        );
        if (replay.open && untracked(props.active) && cols >= 1 && rows >= 1) {
          sentCols = 0;
          sentRows = 0;
          pushResize(id);
        }
      })
      .catch((error: unknown) => {
        if (mine !== attaches || untracked(terminalId) !== id) return;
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
    const id = terminalId();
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

  follow(() => `taskWorkspace.terminals.${terminalId()}`);

  // Initial attach & re-attach when `terminalId` changes (e.g. after reopen).
  effect(() => {
    const id = terminalId();
    if (!untracked(online) || !untracked(supported)) return;
    untracked(() => attach(id));
  });

  // Re-attach cleanly after a host connection drop.
  let wasOpen = untracked(online);
  effect(() => {
    const isOpen = online();
    const back = isOpen && !wasOpen;
    wasOpen = isOpen;
    if (back && untracked(supported)) {
      untracked(() => attach(untracked(terminalId)));
    }
  });

  // Focus and sync resize when this tab becomes visible.
  effect(() => {
    if (!props.active()) return;
    term?.focus();
    const id = untracked(terminalId);
    if (untracked(ended) === undefined && cols >= 1 && rows >= 1) {
      pushResize(id);
    }
  });

  function send(data: string) {
    if (untracked(ended) !== undefined) return;
    if (isReplayAnswer(data, replayedAt)) return;
    void host.call("taskWorkspace", "terminalInput", {
      ...props.tab.target,
      terminalId: untracked(terminalId),
      data,
    });
  }

  function resize(nextCols: number, nextRows: number) {
    if (nextCols < 1 || nextRows < 1) return;
    cols = nextCols;
    rows = nextRows;
    if (resizeTimer !== undefined) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      if (
        !untracked(props.active) ||
        untracked(ended) !== undefined ||
        !untracked(online)
      )
        return;
      pushResize(untracked(terminalId));
    }, 100);
  }

  async function reopen() {
    if (reopening()) return;
    reopening.set(true);
    problem.set("");
    try {
      const opened = await host.call("taskWorkspace", "terminalOpen", {
        ...props.tab.target,
        ...sizeParams(cols, rows),
      });
      ended.set(undefined);
      sentCols = 0;
      sentRows = 0;
      terminalId.set(opened.terminalId);
    } catch (error) {
      logProblem(error);
      problem.set(problemText(error));
    } finally {
      reopening.set(false);
    }
  }

  // Tell the central tab bar whether closing this tab requires termination confirmation.
  props.controller.hooks.isTerminalRunning.set(
    props.tab.id,
    () => ended() === undefined && !problem(),
  );
  cleanup(() => {
    attaches += 1;
    held = undefined;
    if (resizeTimer !== undefined) clearTimeout(resizeTimer);
    props.controller.hooks.isTerminalRunning.delete(props.tab.id);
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
                <If when={title() || props.tab.rootPath}>
                  <View
                    style={{
                      ...row,
                      paddingHorizontal: space[12],
                      paddingVertical: space[8],
                      borderBottomWidth: 1,
                      borderColor: c().border,
                      flexShrink: 0,
                    }}
                  >
                    <Label
                      variant="small"
                      mono
                      tone="muted"
                      lines={1}
                      style={{ flex: 1 }}
                    >
                      {title() || props.tab.rootPath}
                    </Label>
                  </View>
                </If>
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
                    testID={`center-terminal-${props.tab.terminalId}`}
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
                    <View style={{ ...row, gap: space[8] }}>
                      <Button
                        label={uiText("centerFileCloseTab")}
                        tone="ghost"
                        size={control.md}
                        onPress={props.onCloseTab}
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
                retry: () => attach(terminalId()),
              }}
              empty={{ title: uiText("terminalFailed") }}
            />
          </If>
        </If>
      </If>
    </View>
  );
}
