import type {
  AgentRuntimeAccount,
  AgentRuntimeInfo,
  MachineView,
  ProviderUsage,
} from "@yuki/client-contracts";
import { type JSX, computed, signal, View } from "nsh";
import { type RuntimeListing, reachable } from "./listing";

import { EmptyState } from "../../../components/empty-state";
import { ListSkeleton } from "../../../components/loading-skeleton";

import { uiText } from "../../../i18n";
import { AccountParts, Part } from "./account-parts";
import { RuntimeAdminPanel } from "./admin";
import { RuntimeProfilesSection } from "./profiles";
import { follow, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import { problemText } from "../../../services/problem-text";
import {
  SettingCell,
  SettingGroup,
  Button,
  colors,
  Label,
  row,
  Selectable,
  StatusDot,
  control,
  icon,
  space,
  weight,
} from "../../../ui";
import { SettingsPageContainer } from "../layout";
import { emptyStyle, EntityRow, leadingBoxWidth, LetterBox } from "../section";
import { useMachineUsage } from "../machine-usage";
import { addLocalDays, localDayKey } from "../../../usage";
import { tokens } from "../agents/row-model";

import { runtimeLogo } from "../../../components/runtime-logos";
import { RuntimeWords } from "./runtime-hints";
import { reasonText, reasonTone, runtimeReason } from "./status";

/** A runtime's status column: room for "Needs sign-in" and its dot. */
const runtimeLaneWidth = 152;

/** The CLI's own `--version` line may carry its name (`codex-cli 0.167.2`): the number alone. */
function versionOf(runtime: AgentRuntimeInfo): string | undefined {
  const number = runtime.version?.match(/\d+\.\d[\w.+-]*/u)?.[0];
  return number === undefined ? runtime.version : `v${number}`;
}

const custom = (runtime: AgentRuntimeInfo): boolean =>
  runtime.id.startsWith("acp.");

/** What opens under a runtime's row: its account where it has one, its models, its own words. */
function RuntimeDetail(props: {
  listing: RuntimeListing;
  machine: MachineView;
  runtime: AgentRuntimeInfo;
  weekUsage: string | undefined;
  phone: boolean;
}): JSX.Element {
  const c = colors();
  // A missing installation can still offer an installation plan.
  const asksAccount = (): boolean => !custom(props.runtime);
  const account = () => props.listing.account(props.machine, props.runtime.id);
  return (
    <View
      style={{
        gap: space[8],
        // Under the title: the row's inset, the icon's box and the gap after it.
        paddingLeft:
          space[16] + (props.phone ? control.md : space[24]) + space[8],
        paddingRight: space[16],
        paddingTop: space[8],
        paddingBottom: space[12],
        backgroundColor: c().surface,
        borderTopWidth: 1,
        borderColor: c().border,
      }}
    >
      {/* Unasked (no host offers the action), there is no section at all, not a stuck loading. */}
      <If when={asksAccount() && account()}>
        <If
          when={account()?.state === "ready" ? account() : undefined}
          else={
            <Selectable>
              <Label variant="small" tone="muted">
                {account()?.state === "error"
                  ? (account() as { message: string }).message
                  : uiText("modelReadLoading")}
              </Label>
            </Selectable>
          }
        >
          {(ready) => (
            <AccountParts
              runtime={props.runtime}
              machine={props.machine}
              account={(ready() as { account: AgentRuntimeAccount }).account}
            />
          )}
        </If>
      </If>
      <If when={account()?.state === "ready" ? account() : undefined}>
        {(ready) => (
          <RuntimeAdminPanel
            listing={props.listing}
            machine={props.machine}
            runtime={props.runtime.id}
            account={(ready() as { account: AgentRuntimeAccount }).account}
          />
        )}
      </If>
      <If when={!custom(props.runtime)}>
        <RuntimeProfilesSection
          listing={props.listing}
          machine={props.machine}
          runtime={props.runtime}
          phone={props.phone}
        />
      </If>
      <If when={props.weekUsage}>
        {(summary) => (
          <Part title={uiText("runtimeModelUsage")}>
            <Label variant="small" tone="muted">
              {summary()}
            </Label>
          </Part>
        )}
      </If>
      <Part title={uiText("runtimeModels")}>
        <If
          when={props.runtime.models.length}
          else={
            <Label variant="small" tone="muted">
              {uiText("runtimeNoModels")}
            </Label>
          }
        >
          <Selectable style={{ gap: space[2] }}>
            <Each of={props.runtime.models} key={(model) => model.id}>
              {(model) => (
                <Label variant="small" tone="muted">
                  {[
                    model().name,
                    model().name === model().id ? undefined : model().id,
                    model().default ? uiText("runtimeDefaultModel") : undefined,
                    model().efforts.length
                      ? uiText("runtimeEfforts", {
                          levels: model().efforts.join(" / "),
                        })
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Label>
              )}
            </Each>
          </Selectable>
        </If>
      </Part>
      <If when={props.runtime.detail}>
        {(detail) => (
          <Part title={uiText("runtimeDiagnostics")}>
            <RuntimeWords>{detail()}</RuntimeWords>
          </Part>
        )}
      </If>
    </View>
  );
}

function RuntimeRow(props: {
  listing: RuntimeListing;
  machine: MachineView;
  runtime: AgentRuntimeInfo;
  weekUsage: string | undefined;
  phone: boolean;
}): JSX.Element {
  const c = colors();
  const open = signal(false);
  const reason = ():
    | ("failed" | "unauthenticated" | "missing" | "timeout")
    | undefined => runtimeReason(props.runtime);
  const meta = (): string =>
    [
      custom(props.runtime)
        ? uiText("runtimeCustom")
        : uiText("runtimeBuiltIn"),
      versionOf(props.runtime),
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <SettingCell>
      <EntityRow
        grouped
        title={props.runtime.label}
        accessibilityLabel={`${props.runtime.label}, ${uiText(
          reason() ? reasonText[reason()!] : "runtimeAvailable",
        )}`}
        leading={
          <LetterBox
            name={props.runtime.label}
            logo={runtimeLogo(props.runtime.id, props.runtime.label)}
          />
        }
        leadingSize={props.phone ? leadingBoxWidth : undefined}
        meta={meta()}
        stacked={props.phone}
        caret={props.phone}
        laneWidth={runtimeLaneWidth}
        status={{
          label: uiText(reason() ? reasonText[reason()!] : "runtimeAvailable"),
          color: c()[reasonTone(reason())],
        }}
        onPress={() => {
          const next = !open();
          open.set(next);
          if (next && !custom(props.runtime)) {
            props.listing.loadAccount(props.machine, props.runtime.id);
          }
        }}
      />
      <If when={open()}>
        <RuntimeDetail
          listing={props.listing}
          machine={props.machine}
          runtime={props.runtime}
          weekUsage={props.weekUsage}
          phone={props.phone}
        />
      </If>
    </SettingCell>
  );
}

/** Sits in the page header for a selected host and in each group for All hosts. */
export function RuntimeRefresh(props: {
  listing: RuntimeListing;
  machine: MachineView;
  phone: boolean;
}): JSX.Element {
  const host = useHost();
  return (
    <If when={host.can("agents.runtimes") && reachable(props.machine)}>
      <Button
        label={uiText("runtimesCheckAgain")}
        tone="ghost"
        size={props.phone ? control.md : control.sm}
        labelTone="mutedInk"
        icon="refresh"
        spinIcon
        iconSize={icon.sm}
        busy={props.listing.probing(props.machine)}
        style={{ paddingHorizontal: space[4] }}
        onPress={() => void props.listing.refresh(props.machine)}
      />
    </If>
  );
}

/** One machine's runtimes, or why they cannot be shown. */
function MachineRuntimes(props: {
  listing: RuntimeListing;
  machine: MachineView;
  usage: ReadonlyMap<string, string>;
  grouped: boolean;
  phone: boolean;
}): JSX.Element {
  const c = colors();
  const host = useHost();
  const runtimes = (): AgentRuntimeInfo[] | null | undefined =>
    props.listing.installed(props.machine);
  const online = (): boolean => reachable(props.machine);
  const count = (): string => {
    const list = runtimes();
    return [
      props.machine.kind === "primary" ? uiText("runtimePrimary") : "",
      list
        ? uiText(list.length === 1 ? "runtimeOne" : "runtimeCount", {
            count: list.length,
          })
        : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const notice = (text: string): JSX.Element => (
    <SettingCell
      style={{
        ...row,
        gap: space[8],
        paddingHorizontal: space[16],
        paddingVertical: space[12],
      }}
    >
      <StatusDot color={c().strong} />
      <Label variant="small" tone="muted" style={{ flex: 1, minWidth: 0 }}>
        {text}
      </Label>
    </SettingCell>
  );
  return (
    <>
      <If when={props.grouped}>
        <View
          style={{
            ...row,
            paddingHorizontal: space[16],
            paddingTop: space[12],
            paddingBottom: space[8],
            gap: space[8],
          }}
        >
          <View
            style={{
              ...row,
              alignItems: "baseline",
              flex: 1,
              minWidth: 0,
              gap: space[8],
            }}
          >
            <Label
              variant="small"
              weight={weight.medium}
              tone={online() ? "mutedInk" : "muted"}
              lines={1}
            >
              {props.machine.name}
            </Label>
            <If when={count() !== ""}>
              <Label variant="caption" tone="muted" lines={1}>
                {count()}
              </Label>
            </If>
          </View>
          <RuntimeRefresh
            listing={props.listing}
            machine={props.machine}
            phone={props.phone}
          />
        </View>
      </If>
      <SettingGroup>
        <If when={props.listing.error(props.machine)}>
          {(error) => notice(problemText(error()))}
        </If>
        <If
          when={online()}
          else={notice(uiText("runtimesOffline", { name: props.machine.name }))}
        >
          <If
            when={runtimes()}
            else={
              <If
                when={runtimes() === null || !host.can("agents.runtimes")}
                else={notice(uiText("modelReadLoading"))}
              >
                {notice(
                  host.can("agents.runtimes")
                    ? uiText("runtimesMachineUnreachable", {
                        name: props.machine.name,
                      })
                    : uiText("runtimesHostUnsupported"),
                )}
              </If>
            }
          >
            {(list) => (
              <>
                <If when={!list().length}>
                  {notice(
                    uiText("runtimesNoneFound", { name: props.machine.name }),
                  )}
                </If>
                <Each of={list()} key={(item) => item.id}>
                  {(item) => (
                    <RuntimeRow
                      listing={props.listing}
                      machine={props.machine}
                      runtime={item()}
                      weekUsage={props.usage.get(item().id)}
                      phone={props.phone}
                    />
                  )}
                </Each>
              </>
            )}
          </If>
        </If>
      </SettingGroup>
    </>
  );
}

/**
 * Settings › Runtimes: what each machine has to run an agent on, grouped by machine, the primary
 * first. An offline machine keeps its group. Management runs on the selected machine.
 */
export function RuntimeList(props: {
  machineId?: string;
  listing: RuntimeListing;
  phone: boolean;
  header?: JSX.Element;
}): JSX.Element {
  const host = useHost();
  follow(() => "usage");
  const hourly = useMachineUsage(() => props.machineId);
  const usage = computed(() => {
    const labels = new Map<string, string>();
    if (props.machineId === undefined || props.machineId === "") {
      for (const entry of host.section<ProviderUsage[]>("usage", "providers") ??
        []) {
        const total = entry.windows["7d"].total;
        if (total) {
          labels.set(
            entry.provider,
            uiText("runtimeWeekUsage", { usage: tokens(total) }),
          );
        }
      }
      return labels;
    }
    // Match the seven local calendar days shown in Usage for this host.
    const today = localDayKey(Date.now());
    const start = addLocalDays(today, -6);
    const totals = new Map<string, number>();
    for (const bucket of hourly() ?? []) {
      const day = localDayKey(bucket.hour);
      if (day >= start && day <= today) {
        totals.set(
          bucket.provider,
          (totals.get(bucket.provider) ?? 0) + bucket.total,
        );
      }
    }
    for (const [provider, total] of totals) {
      labels.set(
        provider,
        uiText("runtimeHostWeekUsage", { usage: tokens(total) }),
      );
    }
    return labels;
  });
  const machines = (): MachineView[] => {
    const all = props.listing
      .machines()
      .filter((item) => item.status !== "pending");
    if (props.machineId !== undefined && props.machineId !== "") {
      return all.filter((machine) => machine.id === props.machineId);
    }
    return [
      ...all.filter(reachable),
      ...all.filter((machine) => !reachable(machine)),
    ];
  };
  const load = useLoadState({ targets: () => ["machines"] });
  return (
    <SettingsPageContainer phone={props.phone}>
      {props.header}
      <If when={!machines().length}>
        <EmptyState
          size="page"
          width="narrow"
          style={emptyStyle}
          status={load.shown()}
          loading={<ListSkeleton label={uiText("loadingMachines")} />}
          error={{
            title: uiText("machinesDidNotLoad"),
            description: load.why(),
            retry: load.retry,
            retrying: load.retrying(),
          }}
          empty={{
            title: uiText("noMachinesYet"),
            description: uiText("noMachinesYetHint"),
          }}
        />
      </If>
      <Each of={machines()} key={(machine) => machine.id}>
        {(machine) => (
          <MachineRuntimes
            grouped={props.machineId === undefined || props.machineId === ""}
            listing={props.listing}
            machine={machine()}
            usage={usage()}
            phone={props.phone}
          />
        )}
      </Each>
    </SettingsPageContainer>
  );
}
