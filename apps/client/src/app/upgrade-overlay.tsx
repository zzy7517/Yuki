import type { JSX } from "nsh";
import type { Layout } from "../components";
import type { UpgradeStatusView } from "@eta/client-contracts";
import { effect, signal, View } from "nsh";
import { Button, colors, grow, Label, row } from "../components";
import { textFaces } from "../components/theme";
import { Spinner } from "../components/spinner";
import { StatusDot } from "../components/status-dot";
import { control, icon, space, weight } from "../components/tokens";
import { uiText } from "../i18n";
import { platform } from "nsh";
import {
  busyName,
  shortCommit,
  STEPS,
  stepOf,
} from "../pages/settings/updates/view-model";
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
const tickMs = 1_000;

/** Loads the page again, on the web: the host serves the new version's files from now on. */
function reloadPage(): void {
  const page = globalThis as { location?: { reload?: () => void } };
  page.location?.reload?.();
}

/** `m:ss` since `from`. */
function elapsed(from: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - from) / 1000));
  const rest = seconds % 60;
  return `${Math.floor(seconds / 60)}:${rest < 10 ? "0" : ""}${rest}`;
}

/** The phases the host itself does: until the hand-off, an update can be cancelled. */
const CANCELLABLE: readonly string[] = [
  "waiting",
  "fetching",
  "installing",
  "building",
];

/** The step a failure is marked on: where it stopped, or the check when the new host did not hold. */
function failedStep(status: UpgradeStatusView): number {
  return status.state === "rolled-back" || status.state === "broken"
    ? STEPS.length - 1
    : stepOf(status.phase);
}

/** What the screen is about: the update under way, or how the one followed ended. */
const subject = (
  status: UpgradeStatusView | undefined,
  outcome: UpgradeStatusView | undefined,
): UpgradeStatusView | undefined =>
  status?.state === "running" ? status : outcome;

export function UpgradeOverlay(props: { layout: Layout }) {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const phone = () => props.layout === "phone";
  const status = () => host.upgrade();
  const outcome = () => host.upgradeOutcome();
  const about = () => subject(status(), outcome());
  const running = () => status()?.state === "running";
  const unreachable = () => host.upgradeUnreachable();
  const away = () => running() && unreachable();
  const rollingBack = () => status()?.phase === "rolling-back";
  const shown = () => about() !== undefined;
  const clock = signal(Date.now());
  // When the host went away, for "still trying": the moment this saw it away.
  const goneSince = signal<number | undefined>(undefined);
  effect(() => {
    if (away()) goneSince.set(goneSince() ?? Date.now());
    else goneSince.set(undefined);
  });
  effect(() => {
    if (!shown()) return;
    clock.set(Date.now());
    const timer = setInterval(() => clock.set(Date.now()), tickMs);
    return () => clearInterval(timer);
  });
  // The new host holds: the page takes the new version by itself (a native app has its own).
  effect(() => {
    if (outcome()?.state !== "done" || platform.os !== "web") return;
    const timer = setTimeout(reloadPage, tickMs);
    return () => clearTimeout(timer);
  });

  const at = () => about();
  const from = () => shortCommit(at()?.from);
  const to = () => shortCommit(at()?.to ?? at()?.from);
  const current = () =>
    running() ? stepOf(at()?.phase ?? "verifying") : STEPS.length;
  const failedAt = () => (running() ? -1 : failedStep(outcome() ?? at()!));
  const title = (): string => {
    if (running())
      return rollingBack()
        ? uiText("updateScreenRollingBack", { commit: from() })
        : uiText("updateScreenTitle");
    switch (at()?.state) {
      case "done":
        return uiText("updateDoneTitle", { commit: to() });
      case "failed":
        return uiText("updateFailedTitlePlain");
      case "rolled-back":
        return uiText("updateRolledBackScreenTitle", { commit: to() });
      case "cancelled":
        return uiText("updateCancelledStatus");
      case "lost":
        return uiText("updateLostTitle");
      case "broken":
        return uiText("updateBrokenTitle");
      default:
        return "";
    }
  };
  const body = (): string => {
    switch (at()?.state) {
      case "done":
        return uiText("updateDoneBody");
      case "rolled-back":
        return uiText("updateRolledBackScreenBody", { from: from() });
      case "cancelled":
        return uiText("updateCancelledBody", { commit: from() });
      case "lost":
        return uiText("updateLostBody", { commit: from() });
      case "broken":
        return `${uiText("updateBrokenBody", { to: to(), from: from() })} ${uiText("updateBrokenNext")}`;
      default:
        return "";
    }
  };
  /** What the current step waits for, or what went wrong: the host's own sentence. */
  const detail = (): string => {
    const now = at();
    if (now === undefined) return "";
    const waiting = now.state === "running" && now.phase === "waiting";
    if (waiting && (now.busy?.length ?? 0) > 0)
      return uiText("updateWaitingFor", {
        names: (now.busy ?? [])
          .map((item) => busyName(item, uiText))
          .join("; "),
      });
    return now.error ?? "";
  };
  const log = () => at()?.log.slice(-LOG_LINES) ?? [];
  const under = (): string => {
    if (!running()) return body();
    if (away())
      return uiText("updateStillTrying", {
        elapsed: elapsed(goneSince() ?? Date.now(), clock()),
      });
    return uiText("updateScreenSub");
  };
  const canCancel = () =>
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
          <Label variant="body" tone="muted">
            {under()}
          </Label>
          <If when={detail() !== ""}>
            <View testID="upgrade-detail">
              <Label variant="small" tone="mutedInk" lines={3}>
                {detail()}
              </Label>
            </View>
          </If>
          <View style={{ gap: space[4], width: "100%" }}>
            <Each of={STEPS} key={(entry) => entry[0]}>
              {(entry) => {
                const index = STEPS.indexOf(entry());
                // A way back is drawn as none done: everything is being undone.
                const done = () =>
                  running()
                    ? index < current() && !rollingBack()
                    : index < failedAt();
                const now = () => running() && index === current();
                const failed = () => !running() && index === failedAt();
                const mark = (): JSX.Element => {
                  if (failed()) return <StatusDot color={c().red} failed />;
                  if (done())
                    return rollingBack() ? (
                      <StatusDot color={c().faint} />
                    ) : (
                      <StatusDot color={c().green} />
                    );
                  if (!now()) return <StatusDot color={c().faint} />;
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
            <View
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
            </View>
          </If>
          <If when={running() && !away()}>
            <Label variant="small" tone="muted">
              {uiText("updateScreenFoot", {
                elapsed: elapsed(at()?.startedAt ?? Date.now(), clock()),
              })}
            </Label>
          </If>
          <View style={{ ...row, gap: space[8], paddingTop: space[8] }}>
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
            <If when={!running()}>
              <Button
                label={
                  at()?.state === "done"
                    ? uiText("updateReload")
                    : uiText("backToYuki")
                }
                tone="primary"
                size={phone() ? control.touch : control.md}
                onPress={() => {
                  if (at()?.state === "done" && platform.os === "web")
                    reloadPage();
                  else host.acknowledgeUpgrade();
                }}
              />
            </If>
          </View>
        </View>
      </View>
    </If>
  );
}
