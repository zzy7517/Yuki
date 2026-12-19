import { colorScheme, mount, Storage, Text, View } from "nsh";
import { createAppearancePreferences } from "../../src/app/appearance-preferences";
import { Fonts } from "../../src/components/theme";
import { NotificationHost } from "../../src/components/notifications";
import { Appearance } from "../../src/pages/settings/appearance";
import { createHost, Host } from "../../src/services/host";
import {
  createPictureMode,
  PictureModes,
} from "../../src/services/picture-mode";

// Settings › Appearance over a host, with what it was told written out: the mode and the theme
// chosen (`Chosen:`), for the color modes' previews, the theme tiles, a theme of the user's own
// (the device's list, seeded through storage), and the theme file dialog. Storage `phone` draws
// the phone's page.

function Fixture(props: { phone: boolean }) {
  const host = createHost();
  host.state.update((state) => ({
    ...state,
    status: "open",
    targets: {
      ...state.targets,
      agents: { sections: { list: [] }, revisions: {}, version: 0 },
    },
  }));
  const prefs = createAppearancePreferences();
  return (
    <Host.Provider value={host}>
      <PictureModes.Provider value={createPictureMode()}>
        <View style={{ flex: 1 }}>
          <Text>{`Chosen: ${prefs.theme()} ${prefs.paletteId()}`}</Text>
          <Text>{`Preferences: ${prefs.chatWidth()} ${prefs.chatRail()}`}</Text>
          <Text>{`Scheme: ${colorScheme()}`}</Text>
          <View style={{ width: props.phone ? 390 : 544, flex: 1 }}>
            <Fonts.Provider value={prefs.fonts}>
              <Appearance
                phone={props.phone}
                theme={prefs.theme()}
                onTheme={prefs.changeTheme}
                paletteId={prefs.paletteId()}
                onPalette={prefs.changePalette}
                chatWidth={prefs.chatWidth()}
                onChatWidth={prefs.changeChatWidth}
                chatRail={prefs.chatRail()}
                onChatRail={prefs.changeChatRail}
                onFonts={prefs.changeFonts}
              />
            </Fonts.Provider>
          </View>
        </View>
        <NotificationHost />
      </PictureModes.Provider>
    </Host.Provider>
  );
}

void Storage.getItem("phone").then((phone) =>
  mount(() => <Fixture phone={phone === "1"} />),
);
