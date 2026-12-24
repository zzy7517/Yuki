import { Image, type JSX, View } from "nsh";
import photo from "../../../assets/onboard.jpg";
import { fill, Label, Modal, SmoothScroll } from "../../components";
import { media } from "../../components/theme";
import { space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";

/** Room for the pairing actions side by side. */
const formWidth = 480;

export function ConnectionFormDialog(props: {
  title: string;
  children?: JSX.Element;
}) {
  return (
    <Modal
      title={props.title}
      width={formWidth}
      compact
      dismissible={false}
      onClose={() => {}}
    >
      <SmoothScroll
        style={{ flexShrink: 1, minHeight: 0 }}
        contentStyle={{ paddingTop: space[12], gap: space[16] }}
      >
        {props.children}
      </SmoothScroll>
    </Modal>
  );
}

/** The phone hero's photograph, and how wide its headline runs over it. */
const heroHeight = 296;
const headlineWidth = 320;

export function ConnectionIntro() {
  return (
    <View style={{ gap: space[12] }}>
      <Label variant="subtitle">{uiText("connectToOneHostReachEvery")}</Label>
      <Label variant="small" tone="muted">
        {uiText("thePhoneIsOnlyAScreen")}
      </Label>
    </View>
  );
}

export function ConnectionMessage(props: { error: string }) {
  return (
    <If when={props.error}>
      <View style={{ paddingVertical: space[4] }}>
        <Label>{props.error}</Label>
      </View>
    </If>
  );
}

export function PhoneHero() {
  return (
    <View
      style={{
        height: heroHeight,
        flexShrink: 0,
        justifyContent: "flex-end",
        padding: space[16],
        gap: space[8],
      }}
    >
      <Image
        src={photo}
        fadeDuration={0}
        style={{
          ...fill,
          width: "100%",
          height: "100%",
          objectFit: "cover",
          objectPosition: "50% 30%",
        }}
      />
      <View
        style={{
          ...fill,
          backgroundImage: media.headlineShade,
        }}
      />
      <View
        style={{
          ...fill,
          backgroundImage: media.topShade,
        }}
      />
      <Label
        tracking="tight"
        variant="display"
        weight={weight.strong}
        style={{
          color: media.foreground,
          maxWidth: headlineWidth,
        }}
      >
        {uiText("yourMachinesInYourPocket")}
      </Label>
      <Label variant="caption" style={{ color: media.credit }}>
        {uiText("welcomePhotoCredit")}
      </Label>
    </View>
  );
}
