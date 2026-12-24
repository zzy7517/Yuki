import type { Layout } from "../../components";
import type { HostAddress } from "../../services/host";
import type { ConnectionFailure } from "./diagnostics";
import { View } from "nsh";
import {
  Button,
  colors,
  Fonts,
  grow,
  Header,
  Label,
  monoFontFamily,
  row,
  Selectable,
} from "../../components";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { PRODUCT } from "../../product";
import {
  hostDisplayHost,
  hostDisplayOrigin,
} from "../../services/host-storage-key";
import { clock24 } from "../../services/time-format";
import { cardWidth } from "./visuals";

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
  allowChange?: boolean;
  changeLabel?: string;
  onRetry: () => void;
  onChange?: () => void;
}

export function ConnectionError(
  props: RetryProps & {
    message: readonly string[];
    problem?: ConnectionFailure;
    error: string;
    layout: Layout;
    tablet: boolean;
    lastOnline: number | null;
  },
) {
  const c = colors();
  const lost = () => props.tablet && props.problem === "lost";
  const showChange = () =>
    props.allowChange !== false && Boolean(props.onChange);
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
        title={lost() ? uiText("lostTheConnectionToTheHost") : props.message[0]}
        layout={props.layout}
        inset={space[16]}
        dialog
      />
      <View style={{ padding: space[16], gap: lost() ? space[8] : space[12] }}>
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
        <Label tone="mutedInk">
          {lost() ? uiText("agentsKeepRunningOnTheHost") : props.message[1]}
        </Label>
        <If when={props.problem === "local" && props.error}>
          <Mono>{props.error}</Mono>
        </If>
      </View>
      <View
        style={{
          ...row,
          justifyContent: "flex-end",
          borderTopWidth: 1,
          borderColor: c().border,
          gap: space[8],
          padding: space[12],
          paddingHorizontal: space[16],
        }}
      >
        <If
          when={lost()}
          else={
            <>
              <Button
                label={uiText("retry")}
                tone="primary"
                size={control.sm}
                style={{ paddingHorizontal: space[12] }}
                onPress={props.onRetry}
              />
              <If when={showChange()}>
                <Button
                  label={props.changeLabel ?? uiText("changeConnection")}
                  size={control.sm}
                  style={{ paddingHorizontal: space[12] }}
                  onPress={props.onChange!}
                />
              </If>
            </>
          }
        >
          <If when={showChange()}>
            <Button
              label={props.changeLabel ?? uiText("useAnotherHost")}
              size={control.touch}
              labelVariant="body"
              style={{ paddingHorizontal: space[24] }}
              onPress={props.onChange!}
            />
          </If>
          <Button
            label={uiText("retry")}
            tone="primary"
            size={control.touch}
            labelVariant="body"
            style={{ paddingHorizontal: space[24] }}
            onPress={props.onRetry}
          />
        </If>
      </View>
    </View>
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
