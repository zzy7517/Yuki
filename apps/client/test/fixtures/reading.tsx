import { colorScheme, mount, View } from "nsh";
import { chatText } from "../../src/components/editor";
import { palette, Palette } from "../../src/components/theme";
import { Label } from "../../src/ui/text";

function Reading() {
  const colors = () => palette(colorScheme());
  const paragraphs = { text: "第一段。\n\n第二段。" };
  return (
    <Palette.Provider value={colors}>
      <View style={{ backgroundColor: colors().canvas, padding: 16 }}>
        <Label>Reading</Label>
        <chatText.View label="Lines" text={{ text: "第一行。\n第二行。" }} />
        <chatText.View label="Paragraphs" text={paragraphs} />
        <chatText.View label="Streaming" text={paragraphs} streaming />
        <chatText.View label="Compact" text={paragraphs} variant="small" />
        <chatText.View label="List" text={{ text: "- 第一项\n- 第二项" }} />
      </View>
    </Palette.Provider>
  );
}
mount(Reading);
