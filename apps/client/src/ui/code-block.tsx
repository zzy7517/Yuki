import { CodeBlock as Block, CodeBlockHeader } from "shadcn-nsh/code-block";
import { computed, Scroll, signal, View, type JSX } from "nsh";
import { colors, row } from "./theme";
import { border, control, radius, space, weight } from "./tokens";
import { uiText } from "../i18n";
import { Button } from "./button";
import { CopyButton } from "./copy-button";
import { Selectable } from "./selectable";
import { Label } from "./text";

const blockHeight = 224;
const pageBlockHeight = 480;
const lineNumberWidth = 28;

/** A selectable snippet. Long logs start at the latest lines. Copy always uses the source. */
export function CodeBlock(props: {
  title: string;
  code: string;
  copyLabel: string;
  language?: string;
  showLineNumbers?: boolean;
  tailLines?: number;
  size?: "compact" | "page";
}): JSX.Element {
  const c = colors();
  const expanded = signal(false);
  const page = (): boolean => props.size === "page";
  const preview = computed(() => {
    const full = props.code.trimEnd();
    const allLines = full.split("\n");
    const limit = Math.floor(props.tailLines ?? 0);
    const clipped = allLines.length > limit && limit > 0;
    const shownLines =
      clipped && !expanded() ? allLines.slice(-limit) : allLines;
    const startLine = clipped && !expanded() ? allLines.length - limit + 1 : 1;
    return {
      full,
      limit,
      count: allLines.length,
      clipped,
      shownLines,
      startLine,
      text: clipped ? allLines.slice(-limit).join("\n") : full,
    };
  });

  return (
    <Block
      size="sm"
      style={{
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.lg,
        backgroundColor: c().canvas,
        overflow: "hidden",
      }}
    >
      <CodeBlockHeader
        style={{
          ...row,
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[4],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().surface,
        }}
      >
        <Label
          variant="small"
          tone="muted"
          weight={weight.medium}
          style={{ flex: 1 }}
        >
          {props.title}
        </Label>
        <If when={props.language}>
          {(lang) => (
            <Label variant="caption" tone="faint" mono>
              {lang()}
            </Label>
          )}
        </If>
        <CopyButton
          value={() => props.code}
          label={props.copyLabel}
          tooltip={props.copyLabel}
          iconOnly
          tone="ghost"
          size={control.sm}
        />
      </CodeBlockHeader>
      <Scroll
        style={{
          maxHeight: page() ? pageBlockHeight : blockHeight,
        }}
      >
        <If
          when={props.showLineNumbers}
          else={
            <Selectable style={{ padding: space[12] }}>
              <Label variant="small" mono>
                {expanded() ? preview().full : preview().text}
              </Label>
            </Selectable>
          }
        >
          <View style={{ padding: space[12], gap: space[1] }}>
            <Each of={preview().shownLines}>
              {(line, idx) => (
                <View
                  style={{ ...row, alignItems: "flex-start", gap: space[8] }}
                >
                  <Label
                    variant="small"
                    tone="muted"
                    mono
                    style={{
                      width: lineNumberWidth,
                      textAlign: "right",
                      flexShrink: 0,
                    }}
                  >
                    {String(preview().startLine + idx())}
                  </Label>
                  <Selectable style={{ flex: 1, minWidth: 0 }}>
                    <Label variant="small" mono>
                      {line() || " "}
                    </Label>
                  </Selectable>
                </View>
              )}
            </Each>
          </View>
        </If>
      </Scroll>
      <If when={preview().clipped}>
        <Button
          label={
            expanded()
              ? uiText("codeShowRecent", { count: preview().limit })
              : uiText("codeShowAll", { count: preview().count })
          }
          expanded={expanded()}
          tone="ghost"
          labelVariant="caption"
          size={control.md}
          onPress={() => {
            expanded.set(!expanded());
          }}
        />
      </If>
    </Block>
  );
}
