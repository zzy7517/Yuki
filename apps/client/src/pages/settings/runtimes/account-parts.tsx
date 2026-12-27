import { Label, Selectable, space, weight } from "../../../ui";
import type {
  AgentRuntimeAccount,
  AgentRuntimeInfo,
  MachineView,
} from "@yuki/client-contracts";
import { type JSX, View } from "nsh";

import { localizedText as tr, uiText } from "../../../i18n";
import { localTime, percentText } from "../quota";
import { WarningLine } from "../section";
import { LOGIN_COMMANDS } from "./status";

/** A small heading inside an open row. */
export function Part(props: {
  title: string;
  children?: JSX.Element;
}): JSX.Element {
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
}): JSX.Element {
  const auth = () => props.account.auth;
  const usage = () => props.account.usage;
  const command = (): string | undefined =>
    props.isolatedProfile === true
      ? undefined
      : LOGIN_COMMANDS[props.runtime.id];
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
                    (command() ?? "") !== ""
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
                      : props.isolatedProfile === true &&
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
                    <If
                      when={
                        (plan.plan ?? "") ||
                        (plan.email ?? "") ||
                        plan.rateLimited
                      }
                    >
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
                        {`${tr(
                          "Limit resets available",
                          "可用额度重置次数",
                        )} · ${plan.resetsAvailable}`}
                      </Label>
                    </If>
                    <If when={plan.credits?.available}>
                      <Label variant="small" tone="muted">
                        {`${tr("Credits", "剩余额度")} · ${
                          plan.credits?.unlimited === true
                            ? tr("Unlimited", "无限制")
                            : (plan.credits?.balance ?? "—")
                        }`}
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
                            `${tr("Remaining", "剩余")} ${percentText(
                              Math.max(0, 1 - window().usedRatio) * 100,
                            )}`,
                            (window().resetsAt ?? "") !== ""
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
