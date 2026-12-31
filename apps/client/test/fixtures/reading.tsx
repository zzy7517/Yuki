import { Fonts, Palette, Label } from "../../src/ui";
import { colorScheme, mount, View } from "nsh";
import { chatText } from "../../src/components/editor";
import { palette } from "../../src/components/theme";
import { Markdown } from "../../src/components/text";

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
          value={"# 过程标题\n\n说明 **重点** 和 `example`\n\n> 引用段落"}
          variant="reading"
          compactHeadings
        />
        <chatText.View label="Block" text={{ text: "```\nsampleCode\n```" }} />
        <Markdown value="[owner/name#32](https://github.com/owner/name/pull/32)" />
        <chatText.View
          label="URL"
          text={{ text: "https://github.com/owner/name/issues/33" }}
        />
        <chatText.View
          label="Mixed"
          streaming
          text={{ text: "运行`pnpm`和**`git`**。" }}
        />
        <Fonts.Provider value={() => ({ interface: "", mono: "Local Mono" })}>
          <chatText.View label="Custom" text={{ text: "选择`customCode`" }} />
          <Markdown value="笔记`customNote`" variant="reading" />
        </Fonts.Provider>
        <chatText.View
          streaming
          text={{
            text: "1. 第一组\n   - 详情一 `main`\n   - 详情二\n2. 第二组",
          }}
        />
        <chatText.View
          label="Nested"
          text={{
            text: "引言\n\n1. 主项\n   - 子项\n   - 同级\n     - 末级\n2. 回到上级\n\n结语\n\n- 无序项",
          }}
        />
        <chatText.View
          label="Report"
          text={{
            text: "任务概述\n\n补充说明\n\n---\n\n**问题同步**\n\n### 现象\n\n- 影响范围\n\n### 根因\n\n1. 修复方案\n   - 检查入口",
          }}
        />
      </View>
    </Palette.Provider>
  );
}
mount(Reading);
