import { colorScheme, mount, View } from "nsh";
import { chatText } from "../../src/components/editor";
import { palette, Palette } from "../../src/components/theme";
import { Markdown } from "../../src/components/text";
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
        <Label variant="title">Heading</Label>
        <chatText.View
          label="Sections"
          text={{ text: "# 一级\n\n## 二级\n\n### 三级" }}
        />
        <chatText.View
          label="Rich"
          text={{ text: "正文 **强调** 和 `inline`" }}
        />
        <Markdown
          value="说明 **重点** 和 `example`"
          variant="reading"
          compactHeadings
        />
        <Markdown value="[owner/name#32](https://github.com/owner/name/pull/32)" />
        <chatText.View
          label="URL"
          text={{ text: "https://github.com/owner/name/issues/33" }}
        />
      </View>
    </Palette.Provider>
  );
}
mount(Reading);
