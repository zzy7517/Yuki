import type { UpgradeCheckView, UpgradeBusy } from "@yuki/client-contracts";
import { type JSX, signal, View } from "nsh";

import { showToast } from "../../../components/toast";

import { uiText } from "../../../i18n";
import { useHost, upgradeTimeout } from "../../../services/host";
import { refusalCode } from "../../../services/leader-refusal";
import { problemText } from "../../../services/problem-text";
import { Button, Label, Modal, row, control, space, weight } from "../../../ui";
import { busyCounts, busyName, shortCommit } from "./view-model";

/*
 * The question before "Update and restart": what the restart would end on this computer, and
 * the two ways on: wait for that work (the loud one), or restart over it now. What runs on SSH
 * hosts goes on there, and is said so here.
 */

/** How many of the things a restart would end are named; the rest are counted. */
const NAMED = 4;

export function UpdateConfirm(props: {
  view: UpgradeCheckView;
  phone: boolean;
  together: boolean;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const busy = signal(false);
  const problem = signal<string | undefined>();
  const underWay = (): UpgradeBusy[] => props.view.busy;
  const counts = (): { tasks: number; replies: number } =>
    busyCounts(underWay());
  const named = (): UpgradeBusy[] => underWay().slice(0, NAMED);
  const target = (): string => shortCommit(props.view.target);

  async function start(force: boolean): Promise<void> {
    if (busy()) {
      return;
    }
    if (props.together) {
      props.onClose();
      void host.mac.start();
      return;
    }
    busy.set(true);
    problem.set(undefined);
    try {
      const { id } = await host.call<{ id: string }>(
        "upgrade",
        "start",
        {
          force,
        },
        upgradeTimeout,
      );
      host.followUpgrade(id);
      props.onClose();
    } catch (error) {
      if (refusalCode(error) === "upgrade_up_to_date") {
        props.onClose();
        showToast({ title: uiText("updateUpToDate") });
        host.recheckUpgrade();
        return;
      }
      problem.set(problemText(error, host.names));
    } finally {
      busy.set(false);
    }
  }

  const body = (): JSX.Element => (
    <>
      <If when={props.together}>
        <Label variant="body">{uiText("macConfirm")}</Label>
      </If>
      <If when={underWay().length > 0}>
        <Label weight={weight.strong} variant="small">
          {uiText("theRestartWouldStop")}
        </Label>
        <Each of={named()}>
          {(item) => (
            <Label variant="small" tone="mutedInk" lines={2}>
              {busyName(item(), uiText)}
            </Label>
          )}
        </Each>
        <If when={underWay().length > named().length}>
          <Label variant="small" tone="mutedInk">
            {uiText("updateBusyCount", counts())}
          </Label>
        </If>
      </If>
      <Label variant="small" tone="muted">
        {uiText("updateRemoteKeepsOn")}
      </Label>
      <Label variant="small" tone="muted">
        {uiText("updateHostAway")}
      </Label>
      <If when={!props.together}>
        <Label variant="small" tone="muted">
          {uiText("updateNothingLost")}
        </Label>
      </If>
      <If when={problem()}>
        <Label variant="small" tone="red">
          {problem()}
        </Label>
      </If>
    </>
  );

  const wait = (): JSX.Element => (
    <Button
      label={uiText("updateWhenTheyFinish")}
      tone="primary"
      size={props.phone ? control.touch : control.md}
      busy={busy()}
      onPress={() => void start(false)}
    />
  );
  const now = (): JSX.Element => (
    <Button
      label={props.together ? uiText("macProceed") : uiText("restartNow")}
      tone={!props.together && underWay().length > 0 ? "plain" : "primary"}
      size={props.phone ? control.touch : control.md}
      disabled={busy()}
      onPress={() => void start(true)}
    />
  );
  const cancel = (): JSX.Element => (
    <Button
      label={uiText("cancel")}
      size={props.phone ? control.touch : control.md}
      exit
      disabled={busy()}
      onPress={props.onClose}
    />
  );
  return (
    <Modal
      title={
        props.together
          ? uiText("macTitle")
          : uiText("updateConfirmTitle", { commit: target() })
      }
      phone={props.phone}
      sheet={props.phone}
      plainSheetHeader={props.phone}
      overPhoneNavigation
      hideHeader={props.phone}
      compact={!props.phone}
      modalFocus
      dismissible={!busy()}
      onClose={props.onClose}
    >
      <If
        when={props.phone}
        else={
          <View style={{ paddingTop: space[8], gap: space[8] }}>
            {body()}
            <View
              style={{
                ...row,
                gap: space[8],
                justifyContent: "flex-end",
                paddingTop: space[12],
              }}
            >
              {cancel()}
              <If when={!props.together && underWay().length > 0}>{wait()}</If>
              {now()}
            </View>
          </View>
        }
      >
        <View
          style={{
            ...row,
            height: control.touch,
            paddingLeft: space[16],
            paddingRight: space[8],
          }}
        >
          <Label style={{ flex: 1 }}>
            {props.together
              ? uiText("macTitle")
              : uiText("updateConfirmTitle", { commit: target() })}
          </Label>
        </View>
        <View style={{ paddingHorizontal: space[16], gap: space[8] }}>
          {body()}
        </View>
        {/* Cancel is first in the tree; drawn last (column-reverse), as the sheet draws it. */}
        <View
          style={{
            padding: space[16],
            gap: space[8],
            flexDirection: "column-reverse",
          }}
        >
          {cancel()}
          <If when={!props.together && underWay().length > 0}>{wait()}</If>
          {now()}
        </View>
      </If>
    </Modal>
  );
}
