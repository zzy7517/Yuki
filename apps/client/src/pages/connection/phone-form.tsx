import type { JSX } from "nsh";
import { View } from "nsh";
import type { Layout } from "../../components";
import {
  Button,
  colors,
  Field,
  grow,
  Header,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { control, opacity, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { PRODUCT } from "../../product";
import {
  cardWidth,
  ConnectionIntro,
  ConnectionMessage,
  PhoneHero,
} from "./visuals";

/** The least room the intro over the form takes. */
const introHeight = 192;

export function PhonePairingForm(props: {
  remoteFailure: boolean;
  remoteReason: string;
  canRetry: boolean;
  connecting: boolean;
  busy: boolean;
  scanFailure: boolean;
  scanNotice: string;
  scanLabel: string;
  pasteOpen: boolean;
  pairingLink: string;
  error: string;
  onScan: () => void;
  onRetry: () => void;
  onTogglePaste: () => void;
  onPairingLink: (value: string) => void;
  onSubmitLink: () => void;
  onDismissScan: () => void;
}) {
  const c = colors();
  const retryPrimary = () =>
    !props.pasteOpen && props.remoteFailure && props.canRetry;
  const scanPrimary = () => !props.pasteOpen && !retryPrimary();
  return (
    <SmoothScroll style={grow} contentStyle={{ flexGrow: 1 }}>
      <PhoneHero />
      <View
        style={{
          flexGrow: 1,
          minHeight: introHeight,
          justifyContent: "flex-end",
          paddingHorizontal: space[16],
          paddingBottom: space[24],
          paddingTop: space[16],
          gap: space[12],
        }}
      >
        <If
          when={props.remoteFailure}
          else={
            <>
              <Label tracking="tight" variant="display">
                {PRODUCT}
              </Label>
              <ConnectionIntro phone />
            </>
          }
        >
          <Label variant="title">{uiText("cantReachThisHost")}</Label>
          <Label tone="mutedInk">{props.remoteReason}</Label>
        </If>
      </View>
      <View>
        <If when={props.pasteOpen}>
          <View
            style={{
              paddingHorizontal: space[16],
              paddingBottom: space[8],
              gap: space[8],
            }}
          >
            <Label variant="caption" tone="muted">
              {uiText("connectPairingLink")}
            </Label>
            <Field
              label={uiText("connectPairingLink")}
              placeholder={uiText("connectPairingLinkPlaceholder")}
              value={props.pairingLink}
              onChange={props.onPairingLink}
              onSubmit={props.onSubmitLink}
              style={{
                height: control.touch,
                paddingHorizontal: space[12],
              }}
            />
          </View>
        </If>
        <If when={props.error}>
          <View style={{ paddingHorizontal: space[16] }}>
            <ConnectionMessage error={props.error} />
          </View>
        </If>
        <View
          style={{
            paddingHorizontal: space[16],
            paddingTop: space[16],
            paddingBottom: space[32],
            gap: space[8],
          }}
        >
          <If when={props.scanFailure}>
            <View
              role="alert"
              onPress={props.onDismissScan}
              style={{
                ...row,
                minHeight: control.touch,
                paddingVertical: space[12],
                paddingHorizontal: space[12],
                backgroundColor: c().ink,
              }}
            >
              <Label tone="buttonInk" style={{ flex: 1, minWidth: 0 }}>
                {props.scanNotice}
              </Label>
            </View>
          </If>
          <If when={props.pasteOpen}>
            <Button
              label={uiText("connect")}
              tone="primary"
              size={control.touch}
              labelVariant="body"
              disabled={
                !props.pairingLink.trim() || (props.busy && !props.connecting)
              }
              busy={props.connecting}
              onPress={props.onSubmitLink}
            />
          </If>
          <If when={retryPrimary()}>
            <Button
              label={uiText("retry")}
              tone="primary"
              size={control.touch}
              labelVariant="body"
              disabled={props.busy && !props.connecting}
              busy={props.connecting}
              onPress={props.onRetry}
            />
          </If>
          <Button
            label={props.scanLabel}
            tone={scanPrimary() ? "primary" : "plain"}
            size={control.touch}
            labelVariant="body"
            disabled={props.busy}
            busy={scanPrimary() && props.connecting}
            onPress={props.onScan}
          />
          <If when={!props.pasteOpen}>
            <Button
              label={uiText("connectPastePairingLink")}
              tone="ghost"
              size={control.touch}
              labelVariant="body"
              disabled={props.busy}
              onPress={props.onTogglePaste}
            />
          </If>
        </View>
      </View>
    </SmoothScroll>
  );
}

export function TabletPairingCard(props: {
  layout: Layout;
  remoteFailure: boolean;
  remoteReason: string;
  canRetry: boolean;
  connecting: boolean;
  busy: boolean;
  localBusy: boolean;
  scanFailure: boolean;
  scanNotice: string;
  scanLabel: string;
  pasteOpen: boolean;
  pairingLink: string;
  error: string;
  onScan: () => void;
  onRetry: () => void;
  onTogglePaste: () => void;
  onPairingLink: (value: string) => void;
  onSubmitLink: () => void;
}) {
  const c = colors();
  const retryPrimary = () =>
    !props.pasteOpen && props.remoteFailure && props.canRetry;
  const scanPrimary = () => !props.pasteOpen && !retryPrimary();
  return (
    <View
      style={{
        width: "100%",
        maxWidth: cardWidth,
        borderWidth: 1,
        borderColor: c().strong,
        backgroundColor: c().canvas,
      }}
    >
      <Header
        title={
          props.remoteFailure
            ? uiText("cantReachThisHost")
            : uiText("connectToOneHostReachEvery")
        }
        layout={props.layout}
        inset={space[16]}
        dialog
      />
      <View style={{ padding: space[16], gap: space[12] }}>
        <Label tone="mutedInk">
          {props.remoteFailure
            ? props.remoteReason
            : uiText("thePhoneIsOnlyAScreen")}
        </Label>
        <If when={props.pasteOpen}>
          <View style={{ gap: space[8] }}>
            <Label variant="caption" tone="muted">
              {uiText("connectPairingLink")}
            </Label>
            <Field
              label={uiText("connectPairingLink")}
              placeholder={uiText("connectPairingLinkPlaceholder")}
              value={props.pairingLink}
              onChange={props.onPairingLink}
              onSubmit={props.onSubmitLink}
              style={{
                height: control.touch,
                paddingHorizontal: space[12],
              }}
            />
          </View>
        </If>
        <If when={retryPrimary()}>
          <View style={{ alignItems: "flex-start" }}>
            <Button
              label={uiText("connectPastePairingLink")}
              tone="ghost"
              size={control.sm}
              disabled={props.busy}
              onPress={props.onTogglePaste}
            />
          </View>
        </If>
        <ConnectionMessage
          error={props.error || (props.scanFailure ? props.scanNotice : "")}
        />
      </View>
      <View
        style={{
          ...row,
          justifyContent: "space-between",
          borderTopWidth: 1,
          borderColor: c().border,
          gap: space[8],
          padding: space[12],
          paddingHorizontal: space[16],
        }}
      >
        <If
          when={props.pasteOpen || retryPrimary()}
          else={
            <Button
              label={uiText("connectPastePairingLink")}
              tone="ghost"
              size={control.touch}
              labelVariant="body"
              style={{ paddingHorizontal: space[12] }}
              disabled={props.busy}
              onPress={props.onTogglePaste}
            />
          }
        >
          <Button
            label={props.scanLabel}
            size={control.touch}
            labelVariant="body"
            style={{ paddingHorizontal: space[12] }}
            disabled={props.busy}
            onPress={props.onScan}
          />
        </If>
        <If when={retryPrimary()}>
          <Button
            label={uiText("retry")}
            tone="primary"
            size={control.touch}
            labelVariant="body"
            style={{ paddingHorizontal: space[24] }}
            disabled={props.busy && !props.connecting}
            busy={props.connecting}
            onPress={props.onRetry}
          />
        </If>
        <If when={scanPrimary()}>
          <Button
            label={props.scanLabel}
            tone="primary"
            size={control.touch}
            labelVariant="body"
            style={{ paddingHorizontal: space[24] }}
            disabled={props.busy}
            busy={props.connecting}
            onPress={props.onScan}
          />
        </If>
        <If when={props.pasteOpen}>
          <Button
            label={uiText("connect")}
            tone="primary"
            size={control.touch}
            labelVariant="body"
            style={{
              paddingHorizontal: space[24],
              opacity:
                !props.pairingLink.trim() || props.localBusy
                  ? opacity.disabled
                  : 1,
            }}
            disabled={!props.pairingLink.trim() || props.localBusy}
            busy={props.connecting}
            onPress={props.onSubmitLink}
          />
        </If>
      </View>
    </View>
  );
}

export function PhoneConnectionForm(props: {
  children?: JSX.Element;
  address: string;
  remoteFailure: boolean;
  remoteReason: string;
  connecting: boolean;
  busy: boolean;
  scanFailure: boolean;
  scanNotice: string;
  scanLabel: string;
  error: string;
  onConnect: () => void;
  onDismissScan: () => void;
  onScan: () => void;
}) {
  const c = colors();
  return (
    <SmoothScroll style={grow} contentStyle={{ flexGrow: 1 }}>
      <PhoneHero />
      <View
        style={{
          flexGrow: 1,
          minHeight: introHeight,
          justifyContent: "flex-end",
          paddingHorizontal: space[16],
          paddingBottom: space[24],
          paddingTop: space[16],
          gap: space[12],
        }}
      >
        <If
          when={props.remoteFailure}
          else={
            <>
              <Label tracking="tight" variant="display">
                {PRODUCT}
              </Label>
              <ConnectionIntro phone />
            </>
          }
        >
          <Label variant="title">{uiText("cantReachThisHost")}</Label>
          <Label tone="mutedInk">{props.remoteReason}</Label>
        </If>
      </View>
      <View>
        {props.children}
        <ConnectionMessage error={props.error} />
        <View
          style={{
            paddingHorizontal: space[16],
            paddingTop: space[16],
            paddingBottom: space[32],
            gap: space[8],
          }}
        >
          <View style={{ position: "relative" }}>
            <Button
              label={props.remoteFailure ? uiText("retry") : uiText("connect")}
              tone="primary"
              size={control.touch}
              labelVariant="body"
              disabled={
                !props.address.trim() || (props.busy && !props.connecting)
              }
              busy={props.connecting}
              onPress={props.onConnect}
            />
            <If when={props.scanFailure && !props.remoteFailure}>
              <View
                role="alert"
                onPress={props.onDismissScan}
                style={{
                  ...row,
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: 0,
                  minHeight: control.touch,
                  paddingVertical: space[12],
                  paddingHorizontal: space[12],
                  backgroundColor: c().ink,
                }}
              >
                <Label tone="buttonInk" style={{ flex: 1, minWidth: 0 }}>
                  {props.scanNotice}
                </Label>
              </View>
            </If>
          </View>
          <If when={!props.remoteFailure}>
            <Button
              label={props.scanLabel}
              size={control.touch}
              labelVariant="body"
              disabled={props.busy}
              onPress={props.onScan}
            />
          </If>
        </View>
      </View>
    </SmoothScroll>
  );
}
