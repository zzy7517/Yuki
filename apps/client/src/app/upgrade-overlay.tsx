import {
  type JSX,
  effect,
  host as pageHost,
  platform,
  signal,
  View,
  cleanup,
} from "nsh";

import type { UpgradeStatusView } from "@yuki/client-contracts";

import { Spinner } from "../ui/spinner";

import { uiText } from "../i18n";
import {
  busyName,
  nativeUpdateNote,
  shortCommit,
  STEPS,
  stepOf,
  upgradeStateTitle,
} from "../pages/settings/updates/view-model";
import { elapsedMinutesSeconds } from "../services/time-format";
import { verifiedUpdate } from "../services/upgrade-watch";
import { hasWorkspaceDrafts } from "../pages/chat/workspace-state";
import {
  Modal,
  Selectable,
  type Layout,
  Button,
  colors,
  grow,
  Label,
  row,
  textFaces,
  StatusDot,
  control,
  icon,
  space,
  weight,
} from "../ui";
import { useHost } from "../services/host";

/*
 * The update under way, and how it ended: over whatever is open, the six steps and the last of
 * the log. The host is asked by plain HTTP while it is away (`services/upgrade-watch.ts`), so
 * this goes on by itself through the restart: when the new host answers and all holds, the page
 * loads the new version; when the update failed, was cancelled, went back, or stopped partway,
 * it says which, in a sentence, and the way back is a button.
 */

/** How many lines of the log are shown. */
const LOG_LINES = 8;
/** The widest the column is on a computer. */
const columnWidth = 480;
/** A tick of the clock while something is shown. */
const tickMs = 1000;

/** `m:ss` since `from`. */
function elapsed(from: number, now: number): string {
  return elapsedMinutesSeconds(from, now);
}

/** The phases the host itself does: until the hand-off, an update can be cancelled. */
const CANCELLABLE: readonly string[] = [
  "waiting",
  "fetching",
  "installing",
  "building",
];

function stepState(
  status: UpgradeStatusView | undefined,
  index: number,
): "done" | "running" | "failed" | "pending" {
  if (status === undefined) {
    return "pending";
  }
  const { state, phase, failedPhase } = status;
  if (state === "done") {
    if (verifiedUpdate(status)) {
      return "done";
    }
    return phase === "fetching" && index <= stepOf(phase) ? "done" : "pending";
  }
  // An older supervisor did not record whether startup or verification failed.
  if (phase === "rolling-back" && !failedPhase) {
    return "pending";
  }
  const current = stepOf(failedPhase ?? phase);
  if (index < current && phase !== "rolling-back") {
    return "done";
  }
  if (index !== current || state === "cancelled") {
    return "pending";
  }
  return state === "running" && phase !== "rolling-back" ? "running" : "failed";
}

/** What the screen is about: the update under way, or how the one followed ended. */
const subject = (
  status: UpgradeStatusView | undefined,
  outcome: UpgradeStatusView | undefined,
): UpgradeStatusView | undefined =>
  status?.state === "running" ? status : outcome;

export function UpgradeOverlay(props: { layout: Layout }): JSX.Element {
  const host = useHost();
  const close = (): void => {
    host.mac.dismiss();
    host.acknowledgeUpgrade();
  };
  return (
    <If
      when={!!host.mac.message() && host.upgrade()?.state !== "running"}
      else={<HostUpgradeOverlay layout={props.layout} />}
    >
      <Modal
        title={uiText("macTitle")}
        phone={props.layout === "phone"}
        modalFocus
        dismissible={!host.mac.installing()}
        onClose={close}
      >
        <View style={{ gap: space[16], paddingTop: space[12] }}>
          <Label variant="body">{host.mac.message()}</Label>
          <If when={!host.mac.installing()}>
            <Button
              label={host.mac.busy() ? uiText("macStop") : uiText("backToYuki")}
              tone="primary"
              onPress={close}
            />
          </If>
        </View>
      </Modal>
    </If>
  );
}

function HostUpgradeOverlay(props: { layout: Layout }): JSX.Element {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const phone = (): boolean => props.layout === "phone";
  const status = (): UpgradeStatusView | undefined => host.upgrade();
  const outcome = (): UpgradeStatusView | undefined => host.upgradeOutcome();
  const about = (): UpgradeStatusView | undefined =>
    subject(status(), outcome());
  const running = (): boolean => status()?.state === "running";
  const unreachable = (): boolean => host.upgradeUnreachable();
  const away = (): boolean => running() && unreachable();
  const rollingBack = (): boolean => status()?.phase === "rolling-back";
  const needsReload = (): boolean => {
    const result = outcome();
    return (
      platform.os === "web" && result !== undefined && verifiedUpdate(result)
    );
  };
  // Leave the workspace accessible while files or draft annotations need attention.
  const deferred = (): boolean => needsReload() && hasWorkspaceDrafts(host);
  const shown = (): boolean =>
    about() !== undefined && (running() || !deferred());
  const clock = signal(Date.now());
  // When the host went away, for "still trying": the moment this saw it away.
  const goneSince = signal<number | undefined>();
  effect(() => {
    if (away()) {
      goneSince.set(goneSince() ?? Date.now());
    } else {
      goneSince.set(undefined);
    }
  });
  effect(() => {
    if (!shown()) {
      return;
    }
    clock.set(Date.now());
    const timer = setInterval(() => {
      clock.set(Date.now());
    }, tickMs);
    cleanup((): void => {
      clearInterval(timer);
    });
  });
  const manual = signal(false);
  effect(() => {
    manual.set(false);
    const result = outcome();
    if (result === undefined || !needsReload() || deferred()) {
      return;
    }
    const fallback = (): void => {
      if (outcome() === result) {
        manual.set(true);
      }
    };
    const reload = async (): Promise<void> => {
      if (running() || deferred() || outcome() !== result) {
        return;
      }
      try {
        const accepted = await pageHost.call("reloadAfterUpgrade", result.id);
        if (accepted !== true) {
          fallback();
        }
      } catch {
        fallback();
      }
    };
    const timer = setTimeout(() => {
      void reload();
    }, tickMs);
    // The browser may decline navigation even after accepting the call.
    const timeout = setTimeout(fallback, 5 * tickMs);
    cleanup((): void => {
      clearTimeout(timer);
      clearTimeout(timeout);
    });
  });

  const at = (): UpgradeStatusView | undefined => about();
  const from = (): string => shortCommit(at()?.from);
  const to = (): string => shortCommit(at()?.to ?? at()?.from);
  const title = (): string => {
    if (running()) {
      return rollingBack()
        ? uiText("updateScreenRollingBack", { commit: from() })
        : uiText("updateScreenTitle");
    }
    const result = at();
    if (result === undefined) {
      return "";
    }
    return upgradeStateTitle(result, "screen");
  };
  const body = (): string => {
    const result = at();
    if (result === undefined) {
      return "";
    }
    switch (result.state) {
      case "done":
        if (!verifiedUpdate(result)) {
          return result.to !== undefined &&
            result.to !== "" &&
            result.to === result.from
            ? ""
            : uiText("updateVerifyHost");
        }
        if (!needsReload()) {
          return host.mac.enabled ? uiText("macHostOnly") : nativeUpdateNote();
        }
        return manual()
          ? uiText("updateManualReload")
          : uiText("updateDoneBody");
      case "failed":
        return uiText("updateFailedBody");
      case "rolled-back":
        return uiText("updateRolledBackScreenBody", { from: from() });
      case "cancelled":
        return uiText("updateCancelledBody", { commit: from() });
      case "lost":
        return uiText("updateLostBody");
      case "broken":
        return `${uiText("updateBrokenBody", { to: to(), from: from() })} ${uiText("updateBrokenNext")}`;
      case "running":
        return "";
    }
  };
  /** What the current step waits for, or what went wrong: the host's own sentence. */
  const detail = (): string => {
    const now = at();
    if (now === undefined) {
      return "";
    }
    const waiting = now.state === "running" && now.phase === "waiting";
    if (waiting && (now.busy?.length ?? 0) > 0) {
      return uiText("updateWaitingFor", {
        names: (now.busy ?? [])
          .map((item) => busyName(item, uiText))
          .join("; "),
      });
    }
    return now.error ?? "";
  };
  const log = (): string[] => at()?.log.slice(-LOG_LINES) ?? [];
  const under = (): string => {
    if (!running()) {
      return body();
    }
    if (away()) {
      const since = goneSince() ?? Date.now();
      // If both hosts are down, even the rollback result cannot reach this page.
      if (clock() - since >= 5 * 60_000) {
        return uiText("updateScreenSlowSub");
      }
      return uiText("updateStillTrying", { elapsed: elapsed(since, clock()) });
    }
    return uiText("updateScreenSub");
  };
  const canCancel = (): boolean =>
    running() && !unreachable() && CANCELLABLE.includes(at()?.phase ?? "");
  return (
    <If when={shown()}>
      <View
        testID="upgrade-overlay"
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          backgroundColor: c().canvas,
          padding: space[24],
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View
          style={{
            ...grow,
            maxWidth: columnWidth,
            gap: space[16],
            justifyContent: "center",
          }}
        >
          <Label weight={weight.strong} variant="body">
            {title()}
          </Label>
          <If when={under() !== ""}>
            <Label variant="body" tone="muted">
              {under()}
            </Label>
          </If>
          <If when={detail() !== ""}>
            <Selectable testID="upgrade-detail">
              <Label variant="small" tone="mutedInk" lines={3}>
                {detail()}
              </Label>
            </Selectable>
          </If>
          <View style={{ gap: space[4], width: "100%" }}>
            <Each of={STEPS} key={(entry) => entry[0]}>
              {(entry) => {
                const index = STEPS.indexOf(entry());
                const state = (): "done" | "running" | "failed" | "pending" =>
                  stepState(at(), index);
                const done = (): boolean => state() === "done";
                const now = (): boolean => state() === "running";
                const mark = (): JSX.Element => {
                  if (state() === "failed") {
                    return (
                      <StatusDot
                        testID={`upgrade-failed-${entry()[0]}`}
                        color={c().red}
                        failed
                      />
                    );
                  }
                  if (done()) {
                    return (
                      <StatusDot
                        testID={`upgrade-done-${entry()[0]}`}
                        color={c().green}
                      />
                    );
                  }
                  if (!now()) {
                    return <StatusDot color={c().faint} />;
                  }
                  return away() ? (
                    <StatusDot color={c().blue} running />
                  ) : (
                    <Spinner size={icon.sm} tone="muted" />
                  );
                };
                return (
                  <View
                    testID={`upgrade-step-${entry()[0]}`}
                    style={{ ...row, gap: space[12], minHeight: control.lg }}
                  >
                    {mark()}
                    <Label
                      variant="body"
                      tone={now() ? "ink" : done() ? "mutedInk" : "muted"}
                      weight={now() ? weight.medium : weight.regular}
                    >
                      {uiText(entry()[1])}
                    </Label>
                  </View>
                );
              }}
            </Each>
          </View>
          <If when={log().length > 0}>
            {/* As high as these lines unwrapped. A line that wraps takes the room of more,
                and what no longer fits goes from the top: the newest stays in view. */}
            <Selectable
              testID="upgrade-log"
              style={{
                width: "100%",
                maxHeight: type("small").line * LOG_LINES,
                overflow: "hidden",
                justifyContent: "flex-end",
              }}
            >
              <Label variant="small" tone="muted" mono>
                {log().join("\n")}
              </Label>
            </Selectable>
          </If>
          <If when={running() && !away()}>
            <Label variant="small" tone="muted">
              {uiText("updateScreenFoot", {
                elapsed: elapsed(at()?.startedAt ?? Date.now(), clock()),
              })}
            </Label>
          </If>
          <View style={{ ...row, gap: space[8], paddingTop: space[8] }}>
            <If when={host.mac.busy() && running()}>
              <Button
                label={uiText("macStop")}
                tone="plain"
                onPress={() => {
                  host.mac.dismiss();
                }}
              />
            </If>
            <If when={canCancel()}>
              <Button
                label={uiText("cancelUpdate")}
                tone="plain"
                size={phone() ? control.touch : control.md}
                onPress={() =>
                  void host.action(() => host.call("upgrade", "cancel", {}))
                }
              />
            </If>
            <If when={!running() && (!needsReload() || manual())}>
              <Button
                label={
                  needsReload() ? uiText("updateReload") : uiText("backToYuki")
                }
                tone="primary"
                size={phone() ? control.touch : control.md}
                onPress={() => {
                  if (running() || deferred()) {
                    return;
                  }
                  if (needsReload()) {
                    void pageHost.call("reloadAfterUpgrade").catch(() => {});
                  } else {
                    host.acknowledgeUpgrade();
                  }
                }}
              />
            </If>
          </View>
        </View>
      </View>
    </If>
  );
}
