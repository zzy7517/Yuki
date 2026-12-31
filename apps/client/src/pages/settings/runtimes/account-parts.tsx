import type {
  AgentRuntimeAccount,
  AgentRuntimeInfo,
  MachineView,
} from "@yuki/client-contracts";
import { type JSX, View } from "nsh";
import { Label, Selectable, WarningLine, space, weight } from "../../../ui";
import { localizedText as tr, uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { localTime, percentText } from "../quota";
import { LOGIN_COMMANDS } from "./status";

/** A small heading inside a runtime detail or connection dialog section. */
export function Part(props: {
  title: string;
  children?: JSX.Element;
}): JSX.Element {
  return (
    <View style={{ gap: space[2] }}>
      <Label variant="small" weight={weight.medium}>
        {props.title}
      </Label>
      {props.children}
    </View>
  );
}

/** Concise signed-in account summary for a single-line ProviderRow meta line. */
export function accountIdentitySummary(
  account: AgentRuntimeAccount | undefined,
): string | undefined {
  const auth = account?.auth;
  if (auth?.kind !== "logged_in") {
    return undefined;
  }
  const email = auth.email;
  const plan = auth.plan;
  if (
    email !== undefined &&
    email !== "" &&
    plan !== undefined &&
    plan !== ""
  ) {
    return `${email} (${plan})`;
  }
  return email ?? plan ?? auth.method;
}

/** Compact remaining quota window for a single-line ProviderRow meta line. */
export function compactQuotaSummary(
  account: AgentRuntimeAccount | undefined,
): string | undefined {
  const usage = account?.usage;
  if (usage?.kind !== "available" || usage.windows.length === 0) {
    return undefined;
  }
  const first = usage.windows.at(0);
  if (first === undefined) {
    return undefined;
  }
  const remaining = Math.max(0, 1 - first.usedRatio) * 100;
  return uiText("runtimeQuotaRemaining", {
    window: first.label,
    percent: percentText(remaining),
  });
}

function authLoggedInLine(
  auth: Extract<
    NonNullable<AgentRuntimeAccount["auth"]>,
    { kind: "logged_in" }
  >,
): string {
  return [uiText("runtimeSignedIn"), auth.email, auth.plan, auth.method]
    .filter((part): part is string => part !== undefined && part !== "")
    .join(" · ");
}

function authSignedOutLine(
  auth: Exclude<
    NonNullable<AgentRuntimeAccount["auth"]>,
    { kind: "logged_in" }
  >,
  command: string | undefined,
  machineName: string,
): string {
  return [
    auth.kind === "logged_out"
      ? uiText("runtimeSignedOut")
      : uiText("runtimeAuthUnknown"),
    auth.detail,
    command !== undefined && command !== ""
      ? uiText("runtimeHowToSignIn", { command, machine: machineName })
      : undefined,
  ]
    .filter((part): part is string => part !== undefined && part !== "")
    .join(" ");
}

/** Who the runtime is signed in as, and how much of its plan is used: each only where it says. */
export function AccountParts(props: {
  runtime: AgentRuntimeInfo;
  machine: MachineView;
  account: AgentRuntimeAccount;
  isolatedProfile?: boolean;
}): JSX.Element {
  const host = useHost();
  const auth = (): AgentRuntimeAccount["auth"] => props.account.auth;
  const usage = (): AgentRuntimeAccount["usage"] => props.account.usage;
  const canSignInHere = (): boolean =>
    host.can("agents.runtimeAdmin") &&
    (props.account.actions ?? []).includes("login");

  const usageNote = (
    current: NonNullable<AgentRuntimeAccount["usage"]>,
  ): string => {
    if (current.kind === "error") {
      return current.detail;
    }
    if (current.kind === "available") {
      return "";
    }
    if (
      props.isolatedProfile === true &&
      current.kind === "unsupported" &&
      current.reason === "capability_unavailable"
    ) {
      return tr(
        "Isolated account quota is not supported by this runtime yet",
        "该运行方式暂不支持读取隔离账号的独立额度",
      );
    }
    return [
      uiText(
        current.kind === "reauth_required"
          ? "runtimeReauthRequired"
          : "runtimeUsageUnsupported",
      ),
      current.reason,
    ]
      .filter((part): part is string => part !== undefined && part !== "")
      .join(" · ");
  };

  // Never nag the user to open a terminal when in-app sign-in is available on this host.
  const fallbackCommand = (): string | undefined =>
    props.isolatedProfile === true || canSignInHere()
      ? undefined
      : LOGIN_COMMANDS[props.runtime.id];

  return (
    <>
      <If when={auth()}>
        {(value) => {
          const current = value();
          return (
            <Part title={uiText("runtimeSignInTitle")}>
              {current.kind === "logged_in" ? (
                <Selectable>
                  <Label variant="small" tone="muted">
                    {authLoggedInLine(current)}
                  </Label>
                </Selectable>
              ) : (
                <WarningLine
                  outline
                  text={authSignedOutLine(
                    current,
                    fallbackCommand(),
                    props.machine.name,
                  )}
                />
              )}
            </Part>
          );
        }}
      </If>
      <If when={usage()}>
        {(value) => {
          const current = value();
          return (
            <Part title={uiText("runtimePlanUsage")}>
              {current.kind === "available" ? (
                <>
                  <If
                    when={
                      (current.plan !== undefined && current.plan !== "") ||
                      (current.email !== undefined && current.email !== "") ||
                      current.rateLimited
                    }
                  >
                    <Label variant="small" tone="muted">
                      {[
                        current.plan,
                        current.email,
                        current.rateLimited
                          ? uiText("runtimeRateLimited")
                          : undefined,
                      ]
                        .filter(
                          (part): part is string =>
                            part !== undefined && part !== "",
                        )
                        .join(" · ")}
                    </Label>
                  </If>
                  <If when={current.resetsAvailable !== undefined}>
                    <Label variant="small" tone="muted">
                      {`${tr("Limit resets available", "可用额度重置次数")} · ${current.resetsAvailable}`}
                    </Label>
                  </If>
                  <If when={current.credits?.available === true}>
                    <Label variant="small" tone="muted">
                      {`${tr("Credits", "剩余额度")} · ${
                        current.credits?.unlimited === true
                          ? tr("Unlimited", "无限制")
                          : (current.credits?.balance ?? "-")
                      }`}
                    </Label>
                  </If>
                  <Each of={current.windows}>
                    {(window) => (
                      <Label variant="small" tone="muted">
                        {[
                          window().label,
                          uiText("modelQuotaUsed", {
                            percent: percentText(window().usedRatio * 100),
                          }),
                          `${tr("Remaining", "剩余")} ${percentText(
                            Math.max(0, 1 - window().usedRatio) * 100,
                          )}`,
                          window().resetsAt !== undefined &&
                          window().resetsAt !== ""
                            ? uiText("modelQuotaResetsAt", {
                                time: localTime(window().resetsAt),
                              })
                            : undefined,
                        ]
                          .filter(
                            (part): part is string =>
                              part !== undefined && part !== "",
                          )
                          .join(" · ")}
                      </Label>
                    )}
                  </Each>
                </>
              ) : (
                <Selectable>
                  <Label variant="small" tone="muted">
                    {usageNote(current)}
                  </Label>
                </Selectable>
              )}
            </Part>
          );
        }}
      </If>
    </>
  );
}
