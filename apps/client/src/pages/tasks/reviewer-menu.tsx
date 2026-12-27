import {
  configuredTiers,
  dispatchTiersForMachine,
  type DefaultBugReviewer,
  type TaskBoardSettings,
  type TaskDispatchTier,
} from "@yuki/client-contracts";
import { signal, type JSX } from "nsh";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { ActionItem, ActionMenu, settingTriggerStyle } from "../../ui";
import { RuntimePicker } from "../settings/agents/runtime";
import { tierName } from "./dispatch";

/** One selection shared by the host preference and the per-task override. */
export function ReviewerMenu(props: {
  settings?: boolean;
  tier?: TaskDispatchTier | undefined;
  agentId?: string | undefined;
  runtimeLabel?: string | undefined;
  machineId?: string | undefined;
  disabled: boolean;
  phone: boolean;
  onChange: (choice: DefaultBugReviewer | null) => void;
}): JSX.Element {
  const host = useHost();
  const picking = signal(false);
  const tiers = (): ("normal" | "ultra" | "simple" | "complex")[] =>
    configuredTiers(
      dispatchTiersForMachine(
        host.section<TaskBoardSettings>("tasks", "settings"),
        props.machineId,
      ),
    );
  const fallback = (): string =>
    uiText(props.settings === true ? "bugReviewAuto" : "bugReviewDefault");
  const label = (): string => {
    if (props.tier) {
      return tierName(props.tier);
    }
    if (props.runtimeLabel !== undefined && props.runtimeLabel !== "") {
      return props.runtimeLabel;
    }
    const agent = host.agent(props.agentId);
    if (!agent) {
      return fallback();
    }
    const machine = agent.machineId ?? host.primaryId();
    return [
      agent.name,
      props.settings &&
        (props.machineId === undefined || props.machineId === "") &&
        machine &&
        host.names.machine?.(machine),
    ]
      .filter(Boolean)
      .join(" · ");
  };
  return (
    <>
      <ActionMenu
        label={uiText(
          props.settings === true ? "bugReviewDefault" : "bugReviewChoose",
        )}
        value={label}
        truncateValue
        triggerStyle={
          props.settings === true ? settingTriggerStyle() : undefined
        }
        disabled={props.disabled}
      >
        <ActionItem
          label={fallback()}
          checked={
            (props.agentId === undefined || props.agentId === "") &&
            !props.tier &&
            (props.runtimeLabel === undefined || props.runtimeLabel === "")
          }
          onSelect={() => {
            props.onChange(null);
          }}
        />
        <Each of={tiers()}>
          {(tier) => (
            <ActionItem
              label={tierName(tier())}
              checked={props.tier === tier()}
              onSelect={() => {
                props.onChange({ tier: tier() });
              }}
            />
          )}
        </Each>
        <ActionItem
          label={uiText("bugReviewCustom")}
          onSelect={() => {
            picking.set(true);
          }}
        />
      </ActionMenu>
      <If when={picking()}>
        <RuntimePicker
          purpose="reviewer"
          current={props.agentId}
          machineId={props.machineId}
          disabled={props.disabled}
          phone={props.phone}
          onSelect={(agentId) => {
            props.onChange({ agentId });
          }}
          onClose={() => {
            picking.set(false);
          }}
        />
      </If>
    </>
  );
}
