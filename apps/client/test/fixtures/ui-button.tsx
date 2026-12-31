import { colorScheme, mount, setTheme, signal, Text, View } from "nsh";
import { BackButton, Button, CloseButton, Palette } from "../../src/ui";
import { elyColors, palette } from "../../src/components/theme";

function App() {
  const count = signal(0);
  const busy = signal(false);
  const nav = signal("");
  return (
    <View>
      <Button
        label="Save"
        tone="primary"
        busy={busy()}
        onPress={() => {
          count.update((n) => n + 1);
        }}
      />
      <Button
        label="Toggle busy"
        onPress={() => {
          busy.set(!busy());
        }}
      />
      <Button
        label="Remove"
        tone="danger"
        onPress={() => {
          nav.set("remove");
        }}
      />
      <Button
        label="Follow"
        tone="secondary"
        onPress={() => {
          nav.set("follow");
        }}
      />
      <Button
        label="Details"
        tone="link"
        onPress={() => {
          nav.set("details");
        }}
      />
      <Button
        label="Apply theme"
        onPress={() => {
          setTheme({
            cssVars: {
              light: {
                ...elyColors(palette("light")),
                secondary: palette("light").selected,
              },
              dark: {
                ...elyColors(palette("dark")),
                secondary: palette("dark").selected,
              },
            },
          });
        }}
      />
      <BackButton
        onPress={() => {
          nav.set("back");
        }}
      />
      <CloseButton
        onPress={() => {
          nav.set("close");
        }}
      />
      <Text>{`count:${count()} nav:${nav()}`}</Text>
    </View>
  );
}

mount(() => (
  <Palette.Provider value={() => palette(colorScheme())}>
    <App />
  </Palette.Provider>
));
