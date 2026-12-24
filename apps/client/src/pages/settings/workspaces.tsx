/*
 * Settings' Workspaces section: the rules the user switches on, every worktree the host knows of
 * and why it is kept, and what the last looks did.
 *
 * Nothing here decides anything. What a worktree holds is the host's (`workspaces.scan` reads it);
 * what would happen to it is one verdict per worktree, decided in one place (`tasks/cleanup.ts`)
 * and drawn as a sentence (`components/workspace-text.ts`); and what does happen is the host
 * reading it again before it goes. So a page that says "this goes at the next look" is saying what
 * the run will do, not what it hopes.
 */
import { holdHostWhile } from "./host-switch";
import type {
  WorkspaceCleanupSettings,
  WorkspaceSections,
  WorkspaceView,
} from "@yuki/client-contracts";
import {
  DEFAULT_WORKSPACE_CLEANUP_SETTINGS,
  IDLE_DAYS,
  MERGED_DAYS,
} from "@yuki/client-contracts";
import { signal, View, type JSX } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  grow,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { ToggleSwitch } from "../../ui/selection-controls";
import { control, space } from "../../components/tokens";
import { WorkspaceHistory } from "./workspace-history";
import { WorkspaceRemoveDialog } from "./workspace-remove-dialog";
import { factsText, verdictText } from "../../components/workspace-text";
import { formatLocale, uiText } from "../../i18n";
import { useFeatures } from "../../services/features";
import { follow, useHost } from "../../services/host";
import {
  Selectable,
  SettingCell,
  SettingGroup,
  SettingRow,
  settingTriggerStyle,
} from "../../ui";
import { SettingsPageContainer } from "./layout";
import { emptyStyle } from "./section";

/** The day menus' width: as wide as "30 days" and its chevron. */
const daysWidth = 108;
/** A days menu: "Never", or one of `choices` numbers of days. */
function DaysMenu<T extends number>(props: {
  name: string;
  choices: readonly T[];
  value: T | null;
  disabled?: boolean;
  set: (days: T | null) => void;
}) {
  return (
    <ActionMenu
      label={props.name}
      value={daysOf(props.value)}
      disabled={props.disabled}
      triggerStyle={settingTriggerStyle(daysWidth)}
    >
      <ActionItem
        label={uiText("workspacesRuleOff")}
        checked={props.value === null}
        onSelect={() => props.set(null)}
      />
      <Each of={[...props.choices]}>
        {(count) => (
          <ActionItem
            label={daysOf(count())}
            checked={props.value === count()}
            onSelect={() => props.set(count())}
          />
        )}
      </Each>
    </ActionMenu>
  );
}

/** "Never", or a number of days as the menus say it. */
function daysOf(count: number | null) {
  return count === null
    ? uiText("workspacesRuleOff")
    : uiText("workspacesDays", { days: count });
}

export function WorkspaceSettings(props: {
  phone?: boolean;
  machineId?: string;
  onViewAll?: () => void;
  header?: JSX.Element;
}) {
  const host = useHost();
  const features = useFeatures();
  const saving = signal(false);
  const working = signal<"scan" | "runNow">();
  holdHostWhile(() => saving() || !!working());
  const showHistory = signal(false);
  const picked = signal<readonly string[]>([]);
  // Hello carries a snapshot; without a subscription the page keeps that copy and misses every
  // push (startup look, scan, a task's new worktree), so the list looks empty or stuck.
  follow(() => (features.workspaces() ? "workspaces" : undefined));

  // Until the host's settings arrive, the ones it starts with (`DEFAULT_WORKSPACE_CLEANUP_SETTINGS`).
  const settings = (): WorkspaceCleanupSettings =>
    host.section<WorkspaceSections["settings"]>("workspaces", "settings") ??
    DEFAULT_WORKSPACE_CLEANUP_SETTINGS;
  const report = (): WorkspaceSections["report"] | undefined =>
    host.section<WorkspaceSections["report"]>("workspaces", "report");
  const list = (): WorkspaceView[] =>
    (
      host.section<WorkspaceSections["list"]>("workspaces", "list") ?? []
    ).filter((item) => !props.machineId || item.machineId === props.machineId);

  async function save(patch: Partial<WorkspaceCleanupSettings>) {
    if (saving()) return;
    saving.set(true);
    await host.action(() => host.call("workspaces", "setSettings", patch));
    saving.set(false);
  }
  async function run(action: "scan" | "runNow") {
    if (working() || props.machineId) return;
    working.set(action);
    await host.action(() => host.call("workspaces", action, {}));
    working.set(undefined);
  }
  const time = (at: number) =>
    new Intl.DateTimeFormat(formatLocale(), {
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(at));
  const unsigned = () => {
    const scanned = list().filter((one) => one.facts === null);
    return scanned.length;
  };
  return (
    <View style={grow}>
      <If when={!host.can("workspaces.setSettings")}>
        <SmoothScroll style={grow} scrollbar={false}>
          <SettingsPageContainer phone={props.phone}>
            {props.header}
            <EmptyState
              size="page"
              width="narrow"
              style={emptyStyle}
              status={host.state().ops.length ? "error" : "loading"}
              loading={uiText("loadingEllipsis")}
              error={{
                title: uiText("workspacesUnsupported"),
                description: uiText("loadFailedUnsupported"),
              }}
              empty={{ title: uiText("workspacesUnsupported") }}
            />
          </SettingsPageContainer>
        </SmoothScroll>
      </If>
      <If when={host.can("workspaces.setSettings")}>
        <SmoothScroll style={grow} scrollbar={false}>
          <SettingsPageContainer phone={props.phone}>
            {props.header}
            <If
              when={!props.machineId}
              else={
                <View
                  style={{
                    paddingHorizontal: space[16],
                    paddingBottom: space[12],
                    gap: space[8],
                    alignItems: "flex-start",
                  }}
                >
                  <Label variant="small" tone="muted">
                    {uiText("workspacesAllHostsHint")}
                  </Label>
                  <If when={props.onViewAll}>
                    <Button
                      label={uiText("workspacesViewAll")}
                      onPress={() => props.onViewAll?.()}
                    />
                  </If>
                </View>
              }
            >
              <SettingGroup title={uiText("workspacesRules")}>
                <SettingRow
                  name={uiText("workspacesRuleFinished")}
                  hint={uiText("workspacesRuleFinishedHint")}
                >
                  <ToggleSwitch
                    label={uiText("workspacesRuleFinished")}
                    checked={settings().finished}
                    disabled={saving()}
                    onChange={(value) => void save({ finished: value })}
                  />
                </SettingRow>
                <SettingRow
                  wide
                  name={uiText("workspacesRuleMerged")}
                  hint={uiText("workspacesRuleMergedHint")}
                >
                  <DaysMenu
                    name={uiText("workspacesRuleMerged")}
                    choices={MERGED_DAYS}
                    value={settings().merged}
                    disabled={saving()}
                    set={(merged) => void save({ merged })}
                  />
                </SettingRow>
                <SettingRow
                  wide
                  name={uiText("workspacesRuleIdle")}
                  hint={uiText("workspacesRuleIdleHint")}
                >
                  <DaysMenu
                    name={uiText("workspacesRuleIdle")}
                    choices={IDLE_DAYS}
                    value={settings().idle}
                    disabled={saving()}
                    set={(idle) => void save({ idle })}
                  />
                </SettingRow>
                <SettingRow
                  name={uiText("workspacesKeepIgnored")}
                  hint={uiText("workspacesKeepIgnoredHint")}
                >
                  <ToggleSwitch
                    label={uiText("workspacesKeepIgnored")}
                    checked={settings().keepIgnoredFiles}
                    disabled={saving()}
                    onChange={(value) => void save({ keepIgnoredFiles: value })}
                  />
                </SettingRow>
                <SettingRow
                  name={uiText("workspacesDeleteMergedBranch")}
                  hint={uiText("workspacesDeleteMergedBranchHint")}
                >
                  <ToggleSwitch
                    label={uiText("workspacesDeleteMergedBranch")}
                    checked={settings().deleteMergedBranch}
                    disabled={saving()}
                    onChange={(value) =>
                      void save({ deleteMergedBranch: value })
                    }
                  />
                </SettingRow>
                <SettingCell
                  style={{
                    paddingHorizontal: space[16],
                    paddingVertical: space[12],
                    gap: space[8],
                  }}
                >
                  <Label variant="small" tone="muted">
                    {uiText("workspacesGlobalHint")}
                  </Label>
                  <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
                    <Button
                      label={
                        working() === "runNow"
                          ? uiText("workspacesLooking")
                          : uiText("workspacesLookNow")
                      }
                      size={control.sm}
                      disabled={!!working()}
                      onPress={() => void run("runNow")}
                    />
                    <Button
                      label={
                        working() === "scan"
                          ? uiText("workspacesScanning")
                          : uiText("workspacesScan")
                      }
                      size={control.sm}
                      icon="refresh"
                      disabled={!!working()}
                      onPress={() => void run("scan")}
                    />
                  </View>
                </SettingCell>
              </SettingGroup>
            </If>

            <SettingGroup title={uiText("workspacesList")}>
              <If
                when={list().length === 0}
                else={
                  <Each of={list()}>
                    {(entry) => (
                      <WorkspaceRow
                        view={entry()}
                        onRemove={() => picked.set([entry().key])}
                      />
                    )}
                  </Each>
                }
              >
                <SettingCell>
                  <EmptyState
                    size="page"
                    width="narrow"
                    style={emptyStyle}
                    status={unsigned() > 0 ? "loading" : "empty"}
                    loading={uiText("workspacesScanning")}
                    error={null}
                    empty={{
                      title: uiText("workspacesEmpty"),
                      description: uiText("workspacesEmptyHint"),
                    }}
                  />
                </SettingCell>
              </If>
            </SettingGroup>

            <If when={!props.machineId}>
              <SettingGroup
                title={uiText("workspacesReport")}
                actions={
                  <If when={report()?.runs.length}>
                    <Button
                      label={uiText("cleanupHistory")}
                      size={control.sm}
                      tone="ghost"
                      onPress={() => showHistory.set(true)}
                    />
                  </If>
                }
              >
                <SettingCell
                  style={{
                    paddingHorizontal: space[16],
                    paddingVertical: space[12],
                  }}
                >
                  <Label variant="small" tone="muted">
                    <If
                      when={report()?.runs[0]}
                      else={uiText("workspacesNoLookYet")}
                    >
                      {(run) =>
                        uiText("workspacesLastLook", {
                          removed: run().counts.removed,
                          kept: run().counts.kept,
                        })
                      }
                    </If>
                  </Label>
                  <Label
                    variant="small"
                    tone="muted"
                    style={{ marginTop: space[4] }}
                  >
                    <If
                      when={report()?.nextRunAt}
                      else={uiText("workspacesNoNextLook")}
                    >
                      {(at) =>
                        uiText("workspacesNextLook", { time: time(at()) })
                      }
                    </If>
                  </Label>
                </SettingCell>
              </SettingGroup>
            </If>
          </SettingsPageContainer>
        </SmoothScroll>
      </If>
      <If when={showHistory() && report()?.runs.length}>
        <WorkspaceHistory
          runs={report()?.runs ?? []}
          phone={props.phone}
          onClose={() => showHistory.set(false)}
        />
      </If>
      <If when={picked().length > 0}>
        <WorkspaceRemoveDialog
          keys={picked()}
          phone={props.phone}
          onClose={() => picked.set([])}
        />
      </If>
    </View>
  );
}

/** One worktree: the task it is, where it is, what it holds, and what the rules make of it. What
 * machines name — the task's number, the branch, the path — is monospace, as it is everywhere. */
function WorkspaceRow(props: { view: WorkspaceView; onRemove: () => void }) {
  const task = () => props.view.kind === "task";
  // What a screen reader says of the row's Remove, since every row has one.
  const name = () =>
    task()
      ? `#${props.view.number ?? "?"} ${props.view.title ?? ""}`.trim()
      : uiText("workspacesLeftover");
  return (
    <SettingCell
      style={{
        ...row,
        gap: space[12],
        paddingHorizontal: space[16],
        paddingVertical: space[12],
        minHeight: space[48],
      }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <View style={{ ...row, gap: space[4] }}>
          <If when={task()}>
            <Selectable>
              <Label variant="small" tone="muted" mono lines={1}>
                {`#${props.view.number ?? "?"}`}
              </Label>
            </Selectable>
          </If>
          <Selectable style={{ flex: 1, minWidth: 0 }}>
            <Label lines={1}>
              {task() ? (props.view.title ?? "") : uiText("workspacesLeftover")}
            </Label>
          </Selectable>
        </View>
        <Label variant="small" tone="muted" lines={1}>
          {props.view.machineName}
        </Label>
        <If when={props.view.branch}>
          {(branch) => (
            <Selectable>
              <Label variant="small" tone="muted" mono lines={1}>
                {branch()}
              </Label>
            </Selectable>
          )}
        </If>
        <Selectable>
          <Label variant="caption" tone="muted" mono lines={1}>
            {props.view.path}
          </Label>
        </Selectable>
        <If when={factsText(props.view) !== ""}>
          <Label variant="small" tone="muted">
            {factsText(props.view)}
          </Label>
        </If>
        <Label variant="small" tone="muted" lines={2}>
          {props.view.verdict === null ? "" : verdictText(props.view.verdict)}
        </Label>
      </View>
      <Button
        label={uiText("workspacesRemove")}
        accessibilityLabel={uiText("workspacesRemoveOf", { name: name() })}
        size={control.sm}
        tone="plain"
        onPress={props.onRemove}
      />
    </SettingCell>
  );
}
