import type {
  UpgradeBlock,
  UpgradeBusy,
  UpgradeCheckView,
  UpgradePhase,
  UpgradeStatusView,
} from "@yuki/client-contracts";
import { verifiedUpdate } from "../../../services/upgrade-watch";
import { shortDateTime } from "../../../services/time-format";
import { appInfo } from "nsh";
import { uiText } from "../../../i18n";

/*
 * What Settings › Update and the update screen are shown, decided apart from how it is drawn:
 * the same for every skin and every layout (docs/DESIGN.md §3).
 */

/** The steps of an update as the page lists them, in order; the contract's phases between them. */
export const STEPS: readonly (readonly [UpgradePhase, Words])[] = [
  ["waiting", "updateStepWait"],
  ["fetching", "updateStepFetch"],
  ["installing", "updateStepInstall"],
  ["building", "updateStepBuild"],
  ["restarting", "updateStepRestart"],
  ["verifying", "updateStepCheck"],
];

/**
 * Which step a phase belongs to. `stopping` and `backing-up` are the restart's own beginning;
 * `rolling-back` is the way back, drawn under the step that did not hold.
 */
export function stepOf(phase: UpgradePhase): number {
  switch (phase) {
    case "waiting":
      return 0;
    case "fetching":
      return 1;
    case "installing":
      return 2;
    case "building":
      return 3;
    case "restarting":
      return 4;
    case "verifying":
      return 5;
    default:
      return 4;
  }
}

/** A key of the client's words, and how the page says one: `uiText`'s own signature, so a test can hand in its own. */
export type Words = Parameters<typeof uiText>[0];
export type Say = (key: Words, values?: Record<string, unknown>) => string;

/** A commit as a person names it. */
export const shortCommit = (commit: string | null | undefined): string =>
  (commit ?? "").slice(0, 7);

/** When a commit was made: the day and the time, in the page's language. */
export function commitTime(iso: string | null): string {
  return shortDateTime(iso);
}

/** Where the checkout stands, for the section's line and the summary beside "Update". */
export type Standing =
  | "never"
  | "checking"
  | "up-to-date"
  | "behind"
  | "failed"
  | "blocked";

/** `main · a1b2c3d`: the branch and the commit, when the host runs from a working tree. */
export function checkoutName(
  view: Pick<UpgradeCheckView, "branch" | "commit"> | undefined,
): string {
  if (view === undefined || view.commit === null) {
    return "";
  }
  return view.branch === null
    ? shortCommit(view.commit)
    : `${view.branch} · ${shortCommit(view.commit)}`;
}

/**
 * How the section reads: an update under way comes first (its screen is over the app); then
 * what the last check said; nothing checked is its own state, not "up to date".
 */
export function standingOf(
  view: UpgradeCheckView | undefined,
  checking: boolean,
  status: UpgradeStatusView | undefined,
): Standing {
  if (status?.state === "running") {
    return "checking";
  }
  if (checking) {
    return "checking";
  }
  if (view === undefined) {
    return "never";
  }
  if (view.blocked !== null) {
    return "blocked";
  }
  if (view.error !== null) {
    return "failed";
  }
  if (view.available) {
    return "behind";
  }
  return "up-to-date";
}

/** The sentence for why the checkout can't be updated here: the page's own words for a reason it knows, the host's for any other. */
export function blockText(view: UpgradeCheckView, text: Say): string {
  const block: UpgradeBlock | null = view.blocked;
  switch (block) {
    case "dirty":
      return text("updateBlockDirty");
    case "ahead":
      return text("updateBlockAhead", { count: view.ahead });
    case "detached":
      return text("updateBlockDetached");
    case "no-upstream":
      return text("updateBlockNoUpstream");
    case "dev":
      return text("updateBlockDev");
    case "no-supervisor":
      return text("updateBlockNoSupervisor");
    case "status-unreadable":
      return text("updateBlockStatusUnreadable");
    case "no-git":
      return text("updateBlockNoGit");
    case null:
      return "";
    default:
      return view.reason ?? "";
  }
}

/**
 * The word for how the checkout stands under a block: not from here, or not for now (what is
 * in the way is the host's, and the person can take it away and check again).
 */
export function blockedWord(
  view: Pick<UpgradeCheckView, "blocked"> | undefined,
  text: Say,
): string {
  return view?.blocked === "status-unreadable"
    ? text("updateCannotForNow")
    : text("updateCannotHere");
}

/** One thing a restart would end, as the page names it. */
export function busyName(item: UpgradeBusy, text: Say): string {
  return item.kind === "task"
    ? text("busyTaskUpdate", { number: item.number ?? "?", name: item.name })
    : text("busyReplyUpdate", { name: item.name });
}

/** How many task runs and how many replies a restart would end. */
export function busyCounts(busy: readonly UpgradeBusy[]): {
  tasks: number;
  replies: number;
} {
  return {
    tasks: busy.filter((item) => item.kind === "task").length,
    replies: busy.filter((item) => item.kind === "reply").length,
  };
}

/** The commits the page lists and how many it doesn't. */
export function shownCommits(
  view: UpgradeCheckView | undefined,
  most = 30,
): { listed: UpgradeCheckView["commits"]; more: number } {
  const commits = view?.commits ?? [];
  const listed = commits.slice(0, most);
  return { listed, more: Math.max(0, (view?.behind ?? 0) - listed.length) };
}

/** The running code's own metadata, independent of the host's checkout. */
export function appVersion(): string {
  const { version, build } = appInfo();
  const name =
    version !== null && version !== ""
      ? uiText("updateApp", { version })
      : uiText("updateAppUnknown");
  return build == null ? name : `${name} · ${uiText("updateBuild", { build })}`;
}

export function nativeUpdateNote(): string {
  return uiText(appInfo().development ? "updateDevelopment" : "updateNative");
}

export function completionText(status: UpgradeStatusView): string {
  if (verifiedUpdate(status)) {
    return uiText("updateDoneTitle", { commit: shortCommit(status.to) });
  }
  return status.from && status.from === status.to
    ? uiText("updateUpToDate")
    : uiText("updateUnconfirmed");
}

/** Shared UpgradeStatusView.state-to-copy helper for Settings › Update row and full-screen overlay. */
export function upgradeStateTitle(
  status: UpgradeStatusView,
  surface: "row" | "screen",
): string {
  switch (status.state) {
    case "done":
      return completionText(status);
    case "failed":
      return uiText("updateFailedStatus");
    case "rolled-back":
      return surface === "screen"
        ? uiText("updateRolledBackScreenTitle", {
            commit: shortCommit(status.to ?? status.from),
          })
        : uiText("updateRolledBackStatus", {
            commit: shortCommit(status.from),
          });
    case "cancelled":
      return uiText("updateCancelledStatus");
    case "lost":
      return uiText(
        surface === "screen" ? "updateLostTitle" : "updateLostStatus",
      );
    case "broken":
      return uiText(
        surface === "screen" ? "updateBrokenTitle" : "updateBrokenStatus",
      );
    case "running":
      return surface === "screen" ? "" : uiText("updateRunningNow");
  }
}

/** Shared Standing-to-copy helper used by Settings › Update and the Settings overview row. */
export function standingWord(
  standing: Standing,
  view: UpgradeCheckView | undefined,
  options: { compact?: boolean; say?: Say } = {},
): string {
  const say = options.say ?? uiText;
  switch (standing) {
    case "checking":
      return options.compact === true ? "" : say("updateChecking");
    case "never":
      return options.compact === true ? "" : say("updateNeverChecked");
    case "up-to-date":
      return say("updateUpToDate");
    case "behind": {
      const behind = view?.behind ?? 0;
      return behind === 1
        ? say("updateBehindOne")
        : say("updateBehindCount", { count: behind });
    }
    case "failed":
      return say("updateCheckFailed");
    case "blocked":
      return options.compact === true
        ? say("updateCannotHere")
        : blockedWord(view, say);
  }
}
