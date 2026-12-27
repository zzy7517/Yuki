import type {
  WorkspaceDeliveryAction,
  WorkspaceDeliveryRequest,
  WorkspaceStatusView,
} from "@yuki/client-contracts";
import { computed, type JSX, signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  Label,
  row,
  control,
  icon,
  radius,
  space,
  weight,
  CheckControl,
  ConfirmDialog,
  Segmented,
} from "../../ui";
import { uiText } from "../../i18n";
import {
  actionLabel,
  type Delivery,
  type DeliveryCommand,
} from "./workspace-delivery";

interface ActionProps {
  delivery: Delivery;
  status: WorkspaceStatusView;
  phone: boolean;
  narrow: boolean;
  onViewChanges: () => void;
}

export function DeliveryActions(props: ActionProps): JSX.Element {
  const { delivery } = props;
  const c = colors();
  const selected = signal<DeliveryCommand>();
  const dirty = computed(
    () => delivery.view()?.dirty === true || props.status.changes.length > 0,
  );
  const primary = computed(() =>
    props.narrow ? undefined : delivery.actions()[0],
  );
  const menu = computed(() => delivery.actions().slice(props.narrow ? 0 : 1));
  const close = (): void => {
    selected.set(undefined);
  };
  function choose(action: WorkspaceDeliveryAction): void {
    const token = delivery.view()?.token;
    if (token === undefined) {
      return;
    }
    if (action === "pause") {
      void delivery.request({ action, token });
    } else {
      selected.set({ action, token });
    }
  }
  return (
    <>
      <If when={delivery.view() === null}>
        <Button
          testID="composer-git-retry"
          label={uiText("workspacePrRefresh")}
          tooltip={uiText("workspacePrUnavailable")}
          icon="refresh"
          iconOnly
          tone="ghost"
          size={control.sm}
          onPress={() => void delivery.request()}
        />
      </If>
      <If when={delivery.actions().length > 0}>
        <View
          style={{
            ...row,
            backgroundColor: c().canvas,
            borderColor: c().border,
            borderWidth: 1,
            borderRadius: radius.md,
          }}
        >
          <If when={primary()}>
            {(action) => (
              <Button
                testID="composer-git-action"
                tone="ghost"
                label={actionLabel(action(), dirty())}
                icon={action() === "create" ? "gitPullRequest" : undefined}
                tooltip={
                  action() === "pause"
                    ? uiText("deliveryPauseScope")
                    : undefined
                }
                size={control.md}
                labelVariant="small"
                labelWeight={weight.medium}
                busy={delivery.busy()}
                onPress={() => {
                  choose(action());
                }}
              />
            )}
          </If>
          <If when={menu().length > 0}>
            <ActionMenu
              label={uiText("workspacePrActions")}
              icon={props.narrow ? "more" : "down"}
              disabled={delivery.busy()}
              triggerStyle={{
                height: control.md,
                borderLeftWidth: props.narrow ? 0 : 1,
                borderColor: c().border,
              }}
            >
              <Each of={menu()} key={(action) => action}>
                {(action) => (
                  <ActionItem
                    label={actionLabel(action(), dirty())}
                    onSelect={() => {
                      choose(action());
                    }}
                  />
                )}
              </Each>
            </ActionMenu>
          </If>
        </View>
      </If>
      <If when={selected()}>
        {(request) => (
          <DeliveryDialog
            {...props}
            request={request()}
            dirty={dirty()}
            onClose={close}
          />
        )}
      </If>
    </>
  );
}

function DeliveryDialog(
  props: ActionProps & {
    request: DeliveryCommand;
    dirty: boolean;
    onClose: () => void;
  },
): JSX.Element {
  const { delivery, request } = props;
  const action = request.action;
  const start = action === "start";
  const requiresCommit = props.dirty;
  const { pr, base, repo } = delivery.view() ?? {};
  const branch = props.status.branch;
  const path = props.status.path;
  const allowed = signal({
    fixCi: false,
    resolveConflicts: false,
    merge: false,
  });
  const method =
    signal<NonNullable<WorkspaceDeliveryRequest["mergeMethod"]>>("squash");
  const controls = [
    { flag: "fixCi", label: "deliveryAutoFix" },
    { flag: "resolveConflicts", label: "deliveryAutoResolve" },
    { flag: "merge", label: "deliveryAutoMerge" },
  ] as const;
  const valid = computed(
    () =>
      delivery.view()?.token === request.token &&
      delivery.actions().includes(action) &&
      props.dirty === requiresCommit,
  );
  const label = computed(() => actionLabel(action, requiresCommit));
  async function confirm(): Promise<void> {
    if (!valid()) {
      return;
    }
    const options = start
      ? { ...allowed(), ...(allowed().merge ? { mergeMethod: method() } : {}) }
      : {};
    await delivery.request({ ...request, ...options });
    props.onClose();
  }
  return (
    <ConfirmDialog
      phone={props.phone}
      title={label()}
      description={
        start
          ? uiText(pr ? "deliveryTrack" : "deliveryTrackNew")
          : uiText("deliveryOnce")
      }
      confirmLabel={
        start ? uiText(pr ? "deliveryStart" : "deliveryCreateStart") : label()
      }
      busy={delivery.busy()}
      disabled={!valid()}
      onConfirm={() => void confirm()}
      onClose={props.onClose}
    >
      <If when={repo}>
        <Label mono variant="small">
          {repo}
        </Label>
      </If>
      <Label mono variant="small">
        {[
          pr ? `#${pr.number}` : "",
          branch,
          base !== undefined ? `→ ${base}` : "",
        ]
          .filter(Boolean)
          .join(" ")}
      </Label>
      <Label mono variant="caption" tone="mutedInk">
        {path}
      </Label>
      <If when={requiresCommit}>
        <Label variant="small" tone="warningInk">
          {uiText("deliveryCommitAll")}
        </Label>
        <Button
          label={uiText("deliveryReview")}
          size={control.md}
          disabled={delivery.busy()}
          onPress={() => {
            props.onClose();
            props.onViewChanges();
          }}
        />
      </If>
      <If when={start}>
        <Each of={controls} key={(option) => option.flag}>
          {(option) => (
            <CheckControl
              label={uiText(option().label)}
              size={icon.md}
              checked={allowed()[option().flag]}
              disabled={delivery.busy()}
              style={{
                ...row,
                gap: space[8],
                minHeight: props.phone ? control.touch : control.md,
              }}
              onChange={(value) => {
                allowed.update((previous) => ({
                  ...previous,
                  [option().flag]: value,
                }));
              }}
            >
              <Label variant="small" style={{ flex: 1 }}>
                {uiText(option().label)}
              </Label>
            </CheckControl>
          )}
        </Each>
        <If when={allowed().merge}>
          <Label variant="small" tone="mutedInk">
            {uiText("deliveryMergeRule")}
          </Label>
          <View style={row}>
            <Segmented
              options={[
                { value: "squash", label: uiText("deliverySquash") },
                { value: "merge", label: uiText("deliveryMerge") },
                { value: "rebase", label: uiText("deliveryRebase") },
              ]}
              value={method()}
              onChange={(value) => {
                method.set(value);
              }}
            />
          </View>
        </If>
      </If>
      <If when={!valid() && !delivery.busy()}>
        <Label variant="small" tone="warningInk">
          {uiText("deliveryChanged")}
        </Label>
      </If>
    </ConfirmDialog>
  );
}
