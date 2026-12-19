import type {
  UpgradeCheckView,
  UpgradeRemoteView,
  UpgradeStatusView,
} from "@eta/client-contracts";
import type { Layout } from "../../../components";
import { effect, platform, signal, untracked, View } from "nsh";
import {
  Button,
  colors,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../../components";
import { Spinner } from "../../../components/spinner";
import { StatusDot } from "../../../components/status-dot";
import { control, icon, space } from "../../../components/tokens";
import { uiText, useText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { SettingCell, SettingGroup, SettingRow } from "../../../ui";
import { UpdateConfirm } from "./confirm";
import {
  appVersion,
  blockText,
  completionText,
  nativeUpdateNote,
  checkoutName,
  commitTime,
  shortCommit,
  shownCommits,
  standingOf,
  type Standing,
} from "./view-model";

/*
 * Settings › Update: where the checkout the host runs from stands beside its branch's
 * upstream, what an update would bring, and the one action, "Update and restart", behind a
 * question. Nothing is installed on its own.
 *
 * The host says where things stand (`upgrade.check`, asked for when the section opens and by
 * the app a minute after it connects); this only draws it. The update itself, once started, is
 * the app's own screen (`app/upgrade-overlay.tsx`), over whatever is open.
 */

/** A sentence or more in a cell of its own: a reason, a list of files. */
function Note(props: { text: string; mono?: boolean; testID?: string }) {
  return (
    <SettingCell
      testID={props.testID}
      style={{ paddingHorizontal: space[16], paddingVertical: space[12] }}
    >
      <Label
        variant="small"
        tone="muted"
        {...(props.mono ? { mono: true } : {})}
        lines={props.mono ? 4 : undefined}
      >
        {props.text}
      </Label>
    </SettingCell>
  );
}

/** The word for how the checkout stands. */
function standingWord(standing: Standing, behind: number): string {
  switch (standing) {
    case "checking":
      return uiText("updateChecking");
    case "never":
      return uiText("updateNeverChecked");
    case "up-to-date":
      return uiText("updateUpToDate");
    case "behind":
      return behind === 1
        ? uiText("updateBehindOne")
        : uiText("updateBehindCount", { count: behind });
    case "failed":
      return uiText("updateCheckFailed");
    case "blocked":
      return uiText("updateCannotHere");
  }
}

/**
 * The mark that says how the checkout stands: a dot in the state's colour (a cross for a
 * failure or a block, §9), turning while it is being found out. The word for it is the row's
 * own line under the name, where a phone has room too: a colour is not a state by itself.
 */
function StandingMark(props: { standing: Standing }) {
  const c = colors();
  const tone = (): "green" | "red" | "warning" | "muted" => {
    switch (props.standing) {
      case "up-to-date":
        return "green";
      // What there is to look at, the colour of the marks beside "Settings" (§9).
      case "behind":
        return "warning";
      case "failed":
        return "red";
      case "blocked":
        return "warning";
      default:
        return "muted";
    }
  };
  if (props.standing === "checking")
    return <Spinner size={icon.sm} tone="muted" />;
  if (props.standing === "never") return <StatusDot color={c().faint} />;
  return (
    <StatusDot
      color={c()[tone()]}
      failed={props.standing === "failed" || props.standing === "blocked"}
    />
  );
}

/** The word for how the remote program stands on an SSH host. */
function remoteWord(state: UpgradeRemoteView["state"]): string {
  switch (state) {
    case "current":
      return uiText("updateRemoteCurrent");
    case "pending":
      return uiText("updateRemotePending");
    case "older":
      return uiText("updateRemoteOlder");
    case "offline":
      return uiText("updateRemoteOffline");
  }
}

/** Its dot: up to date is done (`green`), one to look at is `warning`, one of another build is
 *  at work (`blue`), and one nothing is known of is quiet (§9). */
function remoteTone(
  state: UpgradeRemoteView["state"],
): "green" | "warning" | "blue" | "faint" {
  switch (state) {
    case "current":
      return "green";
    case "pending":
      return "warning";
    case "older":
      return "blue";
    case "offline":
      return "faint";
  }
}

/** How the last update ended, in a line: for the row that remembers it. */
export function outcomeText(status: UpgradeStatusView): string {
  switch (status.state) {
    case "done":
      return completionText(status);
    case "failed":
      return uiText("updateFailedStatus");
    case "rolled-back":
      return uiText("updateRolledBackStatus", {
        commit: shortCommit(status.from),
      });
    case "cancelled":
      return uiText("updateCancelledStatus");
    case "lost":
      return uiText("updateLostStatus");
    case "broken":
      return uiText("updateBrokenStatus");
    case "running":
      return uiText("updateRunningNow");
    default:
      return "";
  }
}

/**
 * Asks the host where the checkout stands: for the section's header button, and for the app's
 * own look a minute after it connects. A call that fails says why in the banner.
 */
export async function checkForUpdates(
  host: ReturnType<typeof useHost>,
): Promise<void> {
  await host.action(host.checkUpgrade);
  host.refreshUpgrade();
}

export function UpdateSettings(props: { layout: Layout }) {
  const host = useHost();
  const c = colors();
  const phone = () => props.layout === "phone";
  const confirming = signal(false);
  const together = signal(false);
  const view = (): UpgradeCheckView | undefined => host.upgradeCheck();
  const status = () => host.upgrade();
  // A reconnect invalidates the checkout the user was asked about.
  effect(() => {
    if (!view()) {
      confirming.set(false);
      together.set(false);
    }
  });
  const standing = () => standingOf(view(), host.upgradeChecking(), status());
  const commits = () => shownCommits(view());
  const checkout = () => {
    const name = checkoutName(view());
    if (!name) return uiText("updateHostCheckout");
    const at = commitTime(view()?.commitAt ?? null);
    return uiText("updateCheckout", { name: at ? `${name} · ${at}` : name });
  };
  // Opened with nothing checked yet: asked for once. (The app looks on its own a minute after it
  // connects; a check that failed says why in the banner, and is asked for again by hand.)
  if (
    untracked(host.upgradeCheck) === undefined &&
    !untracked(host.upgradeChecking)
  )
    void checkForUpdates(host);
  return (
    <View style={grow}>
      <SmoothScroll style={grow} scrollbar={false} testID="update-settings">
        <If when={platform.os !== "web"}>
          <SettingGroup title={appVersion()}>
            <Note
              text={
                host.mac.enabled
                  ? uiText(view()?.releasePin ? "macHostOnly" : "macLegacy")
                  : nativeUpdateNote()
              }
            />
            <If
              when={
                host.mac.enabled &&
                host.can("upgrade.start") &&
                view()?.releasePin
              }
            >
              <SettingCell
                style={{
                  paddingHorizontal: space[16],
                  paddingVertical: space[12],
                  alignItems: "flex-end",
                }}
              >
                <Button
                  label={uiText("macTitle")}
                  tone="primary"
                  busy={host.mac.busy()}
                  onPress={() => {
                    together.set(true);
                    confirming.set(true);
                  }}
                />
              </SettingCell>
            </If>
          </SettingGroup>
        </If>
        <SettingGroup title={host.address()?.origin}>
          <If when={view()}>
            {(current) => (
              <Note
                text={
                  current().runningCommit
                    ? uiText("updateHostRunning", {
                        commit: shortCommit(current().runningCommit),
                      })
                    : uiText("updateHostUnknown")
                }
              />
            )}
          </If>
          <SettingRow
            testID="update-checkout"
            name={checkout()}
            hint={standingWord(standing(), view()?.behind ?? 0)}
          >
            <StandingMark standing={standing()} />
          </SettingRow>
          <If when={standing() === "behind"}>
            <SettingCell
              testID="update-start"
              style={{
                paddingHorizontal: space[16],
                paddingVertical: space[12],
                alignItems: "flex-end",
              }}
            >
              <Button
                label={uiText("updateAndRestart")}
                tone={host.mac.enabled ? "plain" : "primary"}
                size={phone() ? control.touch : control.md}
                onPress={() => {
                  together.set(false);
                  confirming.set(true);
                }}
              />
            </SettingCell>
          </If>
          <If when={standing() === "blocked" ? view() : undefined}>
            {(blocked) => (
              <>
                <Note
                  text={blockText(blocked(), uiText)}
                  testID="update-blocked"
                />
                <If when={blocked().dirty.length > 0}>
                  <Note
                    text={blocked().dirty.join("\n")}
                    mono
                    testID="update-dirty"
                  />
                </If>
              </>
            )}
          </If>
          <If
            when={
              standing() === "failed" ? (view()?.error ?? undefined) : undefined
            }
          >
            {(error) => <Note text={error()} testID="update-error" />}
          </If>
          <If when={view()?.webDir ?? undefined}>
            {(dir) => (
              <Note
                text={uiText("updateWebOwn", { dir: dir() })}
                testID="update-web-own"
              />
            )}
          </If>
          <If when={status()?.state === "running" ? undefined : status()}>
            {(last) => (
              <SettingRow
                testID="update-last"
                name={uiText("updateLast", { result: outcomeText(last()) })}
                hint={last().error}
              >
                <Label variant="small" tone="muted" mono>
                  {uiText("updateFrom", { commit: shortCommit(last().from) })}
                </Label>
              </SettingRow>
            )}
          </If>
        </SettingGroup>
        <If when={(view()?.remotes.length ?? 0) > 0}>
          <SettingGroup
            title={uiText("updateRemotePrograms")}
            testID="update-remotes"
          >
            <Each of={view()?.remotes ?? []} key={(remote) => remote.machineId}>
              {(remote) => (
                <SettingRow
                  testID={`update-remote-${remote().state}`}
                  name={remote().name}
                  hint={remoteWord(remote().state)}
                >
                  <StatusDot color={c()[remoteTone(remote().state)]} />
                </SettingRow>
              )}
            </Each>
          </SettingGroup>
        </If>
        <If when={standing() === "behind" && commits().listed.length > 0}>
          <SettingGroup title={uiText("whatsNew")} testID="update-commits">
            <Each of={commits().listed} key={(commit) => commit.sha}>
              {(commit) => (
                <SettingCell
                  testID={`update-commit-${commit().sha.slice(0, 7)}`}
                  style={{
                    ...row,
                    paddingHorizontal: space[16],
                    paddingVertical: space[8],
                    gap: space[12],
                  }}
                >
                  <Label
                    variant="small"
                    tone="muted"
                    mono
                    style={{ flexShrink: 0 }}
                  >
                    {shortCommit(commit().sha)}
                  </Label>
                  <Label
                    variant="small"
                    tone="mutedInk"
                    lines={2}
                    style={{ flex: 1 }}
                  >
                    {commit().subject}
                  </Label>
                  <Label variant="small" tone="muted" style={{ flexShrink: 0 }}>
                    {commitTime(commit().at)}
                  </Label>
                </SettingCell>
              )}
            </Each>
            <If when={commits().more > 0}>
              <Note
                text={uiText("updateMoreCommits", { count: commits().more })}
                testID="update-more"
              />
            </If>
          </SettingGroup>
        </If>
      </SmoothScroll>
      <If when={confirming() ? view() : undefined}>
        {(current) => (
          <UpdateConfirm
            together={together()}
            view={current()}
            phone={phone()}
            onClose={() => confirming.set(false)}
          />
        )}
      </If>
    </View>
  );
}
