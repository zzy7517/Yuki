import type {
  AgentRuntimeAccount,
  AgentRuntimeInfo,
  MachineView,
  ProviderUsage,
} from "@yuki/client-contracts";
import type { JSX } from "nsh";
import type { RuntimeListing } from "./listing";
import { computed, signal, View } from "nsh";
import { Button, colors, Label, row, Selectable } from "../../../components";
import { EmptyState } from "../../../components/empty-state";
import { ListSkeleton } from "../../../components/loading-skeleton";
import { StatusDot } from "../../../components/status-dot";
import { control, icon, space, weight } from "../../../components/tokens";
import { uiText, localizedText as tr } from "../../../i18n";
import { RuntimeAdminPanel } from "./admin";
import { RuntimeProfilesSection } from "./profiles";
import { follow, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import { problemText } from "../../../services/problem-text";
import { localTime, percentText } from "../quota";
import { SettingCell, SettingGroup } from "../../../ui";
import { SettingsPageContainer } from "../layout";
import {
  emptyStyle,
  EntityRow,
  leadingBoxWidth,
  LetterBox,
  WarningLine,
} from "../section";
import { useMachineUsage } from "../machine-usage";
import { addLocalDays, localDayKey } from "../../../usage";
import { tokens } from "../setting-row";
import { reachable } from "./listing";
import { runtimeLogo } from "../../../components/runtime-logos";
import { RuntimeWords } from "./runtime-hints";
import {
  isInstalledRuntime,
  LOGIN_COMMANDS,
  reasonText,
  reasonTone,
  runtimeReason,
} from "./status";

/** A runtime's status column: room for "Needs sign-in" and its dot. */
const runtimeLaneWidth = 152;

/** The CLI's own `--version` line may carry its name (`codex-cli 0.167.2`): the number alone. */
function versionOf(runtime: AgentRuntimeInfo) {
  const number = runtime.version?.match(/\d+\.\d[\w.+-]*/)?.[0];
  return number === undefined ? runtime.version : `v${number}`;
}

const custom = (runtime: AgentRuntimeInfo) => runtime.id.startsWith("acp.");

/** A small heading inside an open row. */
function Part(props: { title: string; children?: JSX.Element }) {
  return (
    <View style={{ gap: space[2] }}>
      <Label variant="small" weight={weight.regular}>
        {props.title}
      </Label>
      {props.children}
    </View>
  );
}

/** Who the runtime is signed in as, and how much of its plan is used: each only where it says. */
export function AccountParts(props: {
  runtime: AgentRuntimeInfo;
  machine: MachineView;
  account: AgentRuntimeAccount;
  isolatedProfile?: boolean;
}) {
  const auth = () => props.account.auth;
  const usage = () => props.account.usage;
  const command = () =>
    props.isolatedProfile ? undefined : LOGIN_COMMANDS[props.runtime.id];
  return (
    <>
      <If when={auth()}>
        {(value) => (
          <Part title={uiText("runtimeSignInTitle")}>
            <If
              when={value().kind === "logged_in"}
              else={
                <WarningLine
                  outline
                  text={[
                    value().kind === "logged_out"
                      ? uiText("runtimeSignedOut")
                      : uiText("runtimeAuthUnknown"),
                    (value() as { detail?: string }).detail,
                    command()
                      ? uiText("runtimeHowToSignIn", {
                          command: command()!,
                          machine: props.machine.name,
                        })
                      : undefined,
                  ]
                    .filter(Boolean)
                    .join(" ")}
                />
              }
            >
              <Selectable>
                <Label variant="small" tone="muted">
                  {[
                    uiText("runtimeSignedIn"),
                    ...(value().kind === "logged_in"
                      ? [
                          (value() as { email?: string }).email,
                          (value() as { plan?: string }).plan,
                          (value() as { method?: string }).method,
                        ]
                      : []),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Label>
              </Selectable>
            </If>
          </Part>
        )}
      </If>
      <If when={usage()}>
        {(value) => (
          <Part title={uiText("runtimePlanUsage")}>
            <If
              when={value().kind === "available" ? value() : undefined}
              else={
                <Selectable>
                  <Label variant="small" tone="muted">
                    {value().kind === "error"
                      ? (value() as { detail: string }).detail
                      : props.isolatedProfile &&
                          value().kind === "unsupported" &&
                          (value() as { reason?: string }).reason ===
                            "capability_unavailable"
                        ? tr(
                            "Isolated account quota is not supported by this runtime yet",
                            "该运行方式暂不支持读取隔离账号的独立额度",
                          )
                        : [
                            uiText(
                              value().kind === "reauth_required"
                                ? "runtimeReauthRequired"
                                : "runtimeUsageUnsupported",
                            ),
                            (value() as { reason?: string }).reason,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                  </Label>
                </Selectable>
              }
            >
              {(available) => {
                const plan = available() as Extract<
                  AgentRuntimeAccount["usage"],
                  { kind: "available" }
                >;
                return (
                  <>
                    <If when={plan.plan || plan.email || plan.rateLimited}>
                      <Label variant="small" tone="muted">
                        {[
                          plan.plan,
                          plan.email,
                          plan.rateLimited
                            ? uiText("runtimeRateLimited")
                            : undefined,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Label>
                    </If>
                    <If when={plan.resetsAvailable !== undefined}>
                      <Label variant="small" tone="muted">
                        {tr("Limit resets available", "可用额度重置次数") +
                          " · " +
                          plan.resetsAvailable}
                      </Label>
                    </If>
                    <If when={plan.credits?.available}>
                      <Label variant="small" tone="muted">
                        {tr("Credits", "剩余额度") +
                          " · " +
                          (plan.credits?.unlimited
                            ? tr("Unlimited", "无限制")
                            : (plan.credits?.balance ?? "—"))}
                      </Label>
                    </If>
                    <Each of={plan.windows}>
                      {(window) => (
                        <Label variant="small" tone="muted">
                          {[
                            window().label,
                            uiText("modelQuotaUsed", {
                              percent: percentText(window().usedRatio * 100),
                            }),
                            tr("Remaining", "剩余") +
                              " " +
                              percentText(
                                Math.max(0, 1 - window().usedRatio) * 100,
                              ),
                            window().resetsAt
                              ? uiText("modelQuotaResetsAt", {
                                  time: localTime(window().resetsAt),
                                })
                              : undefined,
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </Label>
                      )}
                    </Each>
                  </>
                );
              }}
            </If>
          </Part>
        )}
      </If>
    </>
  );
}

/** What opens under a runtime's row: its account where it has one, its models, its own words. */
function RuntimeDetail(props: {
  listing: RuntimeListing;
  machine: MachineView;
  runtime: AgentRuntimeInfo;
  weekUsage: string | undefined;
  phone: boolean;
}) {
  const c = colors();
  // A missing installation can still offer an installation plan.
  const asksAccount = () => !custom(props.runtime);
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
}) {
  const c = colors();
  const open = signal(false);
  const reason = () => runtimeReason(props.runtime);
  const meta = () =>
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
          if (next && !custom(props.runtime))
            props.listing.loadAccount(props.machine, props.runtime.id);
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

/** One machine's runtimes, or why they cannot be shown. */
function MachineRuntimes(props: {
  listing: RuntimeListing;
  machine: MachineView;
  usage: ReadonlyMap<string, string>;
  phone: boolean;
}) {
  const c = colors();
  const host = useHost();
  const runtimes = () => {
    const list = props.listing.runtimes(props.machine);
    return list ? list.filter(isInstalledRuntime) : list;
  };
  const online = () => reachable(props.machine);
  const count = () => {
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
  const notice = (text: string) => (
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
        <If when={online()}>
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
      </View>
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
}) {
  const host = useHost();
  follow(() => "usage");
  const hourly = useMachineUsage(() => props.machineId);
  const usage = computed(() => {
    const labels = new Map<string, string>();
    if (!props.machineId) {
      for (const entry of host.section<ProviderUsage[]>("usage", "providers") ??
        []) {
        const total = entry.windows["7d"].total;
        if (total)
          labels.set(
            entry.provider,
            uiText("runtimeWeekUsage", { usage: tokens(total) }),
          );
      }
      return labels;
    }
    // Match the seven local calendar days shown in Usage for this host.
    const today = localDayKey(Date.now());
    const start = addLocalDays(today, -6);
    const totals = new Map<string, number>();
    for (const bucket of hourly() ?? []) {
      const day = localDayKey(bucket.hour);
      if (day >= start && day <= today)
        totals.set(
          bucket.provider,
          (totals.get(bucket.provider) ?? 0) + bucket.total,
        );
    }
    for (const [provider, total] of totals) {
      labels.set(
        provider,
        uiText("runtimeHostWeekUsage", { usage: tokens(total) }),
      );
    }
    return labels;
  });
  const machines = () => {
    const all = props.listing
      .machines()
      .filter((item) => item.status !== "pending");
    if (props.machineId)
      return all.filter((machine) => machine.id === props.machineId);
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
