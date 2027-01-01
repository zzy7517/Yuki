import type { AgentRuntimeInfo, MachineView } from "@yuki/client-contracts";
import { signal, View, windowSize, type JSX } from "nsh";
import { runtimeLogo } from "../../../components/runtime-logos";
import { uiText } from "../../../i18n";
import {
  Button,
  Label,
  Modal,
  SearchField,
  SmoothScroll,
  border,
  colors,
  control,
  dialogWidth,
  focusRing,
  grow,
  radius,
  row,
  space,
  weight,
} from "../../../ui";
import { LetterBox } from "../section";
import { BuiltinDialogBody, CustomAcpDialogBody } from "./connection-dialog";
import type { RuntimeListing } from "./listing";
import { isCustomAcpRuntime, reasonText, runtimeReason } from "./status";

const pickerWidth = 224;
const splitWidth = dialogWidth.lg + pickerWidth;

interface Choice {
  id: string;
  label: string;
  runtime?: AgentRuntimeInfo;
}

/** A runtime belongs to one machine. Only offer built-ins that machine returned. */
export function AddRuntimeDialog(props: {
  machine: MachineView;
  listing: RuntimeListing;
  phone: boolean;
  onClose: () => void;
}): JSX.Element {
  const c = colors();
  const query = signal("");
  const selected = signal<Choice | undefined>();
  const split = (): boolean =>
    !props.phone && windowSize().width >= splitWidth + space[48];
  const choices = (): Choice[] => {
    const needle = query().trim().toLowerCase();
    return [
      ...(props.listing.runtimes(props.machine) ?? [])
        .filter((runtime) => !isCustomAcpRuntime(runtime))
        .map((runtime) => ({ id: runtime.id, label: runtime.label, runtime })),
      { id: "custom", label: uiText("runtimeCustomAcp") },
    ].filter((choice) =>
      `${choice.label} ${choice.id}`.toLowerCase().includes(needle),
    );
  };
  const selection = (): Choice[] => {
    const choice = selected();
    return choice === undefined ? [] : [choice];
  };
  return (
    <Modal
      title={uiText("runtimeAdd")}
      subtitle={props.machine.name}
      width={split() ? splitWidth : dialogWidth.lg}
      height={
        props.phone
          ? "100%"
          : Math.min(dialogWidth.lg, windowSize().height - space[64])
      }
      phone={props.phone}
      phonePage={props.phone}
      modalFocus
      overPhoneNavigation
      onClose={props.onClose}
    >
      <View style={{ ...grow, flexDirection: "row", alignItems: "stretch" }}>
        <If when={split() || !selected()}>
          <View
            style={
              split()
                ? {
                    width: pickerWidth,
                    borderRightWidth: border.hair,
                    borderColor: c().border,
                    backgroundColor: c().surface,
                  }
                : grow
            }
          >
            <View style={{ padding: space[12] }}>
              <SearchField
                label={uiText("runtimeSearch")}
                compact
                value={query()}
                onChange={(next) => {
                  query.set(next);
                }}
              />
            </View>
            <SmoothScroll style={grow} scrollbar={false}>
              <View
                style={{
                  paddingHorizontal: space[8],
                  paddingBottom: space[12],
                  gap: space[2],
                }}
              >
                <Each of={choices()} key={(option) => option.id}>
                  {(option) => (
                    <View
                      role="button"
                      accessibilityLabel={option().label}
                      accessibilityState={{
                        selected: selected()?.id === option().id,
                      }}
                      focusVisibleStyle={focusRing(c(), "inset")}
                      hoverStyle={{ backgroundColor: c().selectedSoft }}
                      style={{
                        ...row,
                        cursor: "pointer",
                        gap: space[8],
                        padding: space[8],
                        borderRadius: radius.md,
                        backgroundColor:
                          selected()?.id === option().id
                            ? c().selectedSoft
                            : undefined,
                      }}
                      onPress={() => {
                        selected.set(option());
                      }}
                    >
                      <LetterBox
                        name={option().label}
                        size={space[24]}
                        logo={runtimeLogo(option().id, option().label)}
                      />
                      <View style={{ ...grow, gap: space[2] }}>
                        <Label weight={weight.medium} lines={1}>
                          {option().label}
                        </Label>
                        <If when={option().runtime}>
                          {(runtime) => (
                            <Label variant="caption" tone="muted">
                              {status(runtime())}
                            </Label>
                          )}
                        </If>
                      </View>
                    </View>
                  )}
                </Each>
                <If when={choices().length === 0}>
                  <Label tone="muted" variant="small">
                    {uiText("runtimeNoMatch")}
                  </Label>
                </If>
              </View>
            </SmoothScroll>
          </View>
        </If>
        <If when={split() && !selected()}>
          <View
            style={{
              ...grow,
              justifyContent: "center",
              padding: space[32],
              gap: space[8],
            }}
          >
            <Label weight={weight.medium}>
              {uiText("runtimePick", { machine: props.machine.name })}
            </Label>
            <Label tone="muted" variant="small">
              {uiText("runtimePickHint")}
            </Label>
          </View>
        </If>
        {/* Key by id so drafts and pending probes never move to another runtime. */}
        <Each of={selection()} key={(option) => option.id}>
          {(option) => (
            <View style={{ ...grow, minWidth: 0 }}>
              <View
                style={{
                  ...row,
                  paddingHorizontal: space[16],
                  paddingTop: space[12],
                  gap: space[8],
                }}
              >
                <If when={!split()}>
                  <Button
                    label={uiText("runtimeAll")}
                    icon="arrowLeft"
                    tone="ghost"
                    size={control.sm}
                    onPress={() => {
                      selected.set(undefined);
                    }}
                  />
                </If>
                <Label weight={weight.medium} lines={1}>
                  {option().label}
                </Label>
              </View>
              <If
                when={option().runtime}
                else={<CustomAcpDialogBody {...props} />}
              >
                {(runtime) => (
                  <SmoothScroll style={grow} scrollbar={false}>
                    <BuiltinDialogBody
                      initial={runtime()}
                      machine={props.machine}
                      listing={props.listing}
                      phone={props.phone}
                    />
                  </SmoothScroll>
                )}
              </If>
            </View>
          )}
        </Each>
      </View>
    </Modal>
  );
}

function status(runtime: AgentRuntimeInfo): string {
  const reason = runtimeReason(runtime);
  return uiText(reason === undefined ? "runtimeAvailable" : reasonText[reason]);
}
