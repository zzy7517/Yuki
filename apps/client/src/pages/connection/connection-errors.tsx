import type { HostAddress } from "../../services/host";
import type { ConnectionFailure } from "./diagnostics";
import { View } from "nsh";
import {
  Button,
  Fonts,
  grow,
  Label,
  Modal,
  monoFontFamily,
  row,
  Selectable,
  SmoothScroll,
} from "../../components";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { PRODUCT } from "../../product";
import {
  hostDisplayHost,
  hostDisplayOrigin,
} from "../../services/host-storage-key";
import { clock24 } from "../../services/time-format";
import { hostSentence } from "../../services/problem-text";
import { Disclosure } from "../../ui/disclosure";

const detailMaxHeight = 240;

function Mono(props: { children?: string }) {
  const fonts = Fonts();
  return (
    <Selectable>
      <Label
        variant="small"
        tone="muted"
        style={{ fontFamily: monoFontFamily(fonts()) }}
      >
        {props.children}
      </Label>
    </Selectable>
  );
}

function lastSeen(address?: HostAddress, lastOnline?: number | null) {
  const host = hostDisplayHost(address);
  return lastOnline
    ? host +
        uiText("lastOnline", {
          toLocaleTimeString: clock24(lastOnline),
        })
    : host;
}

interface RetryProps {
  address?: HostAddress;
  changeLabel?: string;
  onRetry: () => void;
  onChange?: () => void;
}

export function ConnectionDialog(
  props: RetryProps & {
    message: readonly string[];
    problem?: ConnectionFailure;
    error: string;
    busy?: boolean;
    tablet: boolean;
    lastOnline: number | null;
  },
) {
  const lost = () => props.tablet && props.problem === "lost";
  const launchError = () =>
    props.problem === "local" ||
    props.problem === "offline" ||
    props.problem === "checksum"
      ? props.error
      : "";
  const reason = () => {
    if (lost()) return uiText("agentsKeepRunningOnTheHost");
    if (props.problem !== "local" || !props.error) return props.message[1];
    if (/\b(?:ERR_)?MODULE_NOT_FOUND\b/.test(props.error))
      return uiText("localHostMissingModule");
    return hostSentence(props.error);
  };
  const detail = () => (launchError() !== reason() ? launchError() : "");
  return (
    <Modal
      title={lost() ? uiText("lostTheConnectionToTheHost") : props.message[0]}
      compact
      dismissible={false}
      onClose={() => {}}
    >
      <View style={{ paddingTop: space[8], gap: space[8], flexShrink: 1 }}>
        <If
          when={lost()}
          else={
            <If
              when={
                (props.problem === "address" ||
                  props.problem === "not-yuki" ||
                  props.problem === "lost") &&
                props.address
              }
            >
              <Mono>{hostDisplayOrigin(props.address)}</Mono>
            </If>
          }
        >
          <Label tone="muted">
            {lastSeen(props.address, props.lastOnline)}
          </Label>
        </If>
        <If when={reason()}>
          <Label tone="mutedInk">{reason()}</Label>
        </If>
        <If when={detail()}>
          <Disclosure.Root defaultOpen>
            <Disclosure.Trigger label={uiText("showDetails")} />
            <Disclosure.Content style={{ flexShrink: 1 }}>
              <SmoothScroll
                style={{ flexShrink: 1, maxHeight: detailMaxHeight }}
              >
                <Mono>{detail()}</Mono>
              </SmoothScroll>
            </Disclosure.Content>
          </Disclosure.Root>
        </If>
      </View>
      <View
        style={{
          ...row,
          justifyContent: "flex-end",
          gap: space[8],
          paddingTop: space[16],
          flexShrink: 0,
        }}
      >
        <If when={props.onChange}>
          {(change) => (
            <Button
              label={
                props.changeLabel ??
                uiText(lost() ? "useAnotherHost" : "changeConnection")
              }
              tone="ghost"
              size={lost() ? control.touch : control.md}
              onPress={change()}
            />
          )}
        </If>
        <Button
          label={uiText("retry")}
          tone="primary"
          size={lost() ? control.touch : control.md}
          disabled={props.busy}
          busy={props.busy}
          onPress={props.onRetry}
        />
      </View>
    </Modal>
  );
}

export function LostPhoneConnection(
  props: RetryProps & { lastOnline: number | null },
) {
  return (
    <View style={{ ...grow, width: "100%" }}>
      <View
        style={{
          ...grow,
          justifyContent: "flex-end",
          gap: space[8],
          paddingHorizontal: space[16],
          paddingBottom: space[32],
        }}
      >
        <Label tracking="tight" variant="display">
          {PRODUCT}
        </Label>
        <Label tracking="tight" variant="title">
          {uiText("lostTheConnectionToTheHost")}
        </Label>
        <Label tone="muted">{lastSeen(props.address, props.lastOnline)}</Label>
        <Label tone="muted">{uiText("agentsKeepRunningOnTheHost")}</Label>
      </View>
      <View
        style={{
          paddingHorizontal: space[16],
          paddingTop: space[8],
          paddingBottom: space[32],
          gap: space[8],
        }}
      >
        <Button
          label={uiText("retry")}
          tone="primary"
          size={control.touch}
          labelVariant="body"
          onPress={props.onRetry}
        />
        <If when={props.onChange}>
          <Button
            label={props.changeLabel ?? uiText("useAnotherHost")}
            size={control.touch}
            labelVariant="body"
            onPress={props.onChange!}
          />
        </If>
      </View>
    </View>
  );
}
