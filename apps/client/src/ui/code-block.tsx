import { computed, Scroll, signal, View } from "nsh";
import { colors, row } from "../components/theme";
import { control, space, weight } from "../components/tokens";
import { uiText } from "../i18n";
import { Button } from "./button";
import { CopyButton } from "./copy-button";
import { Selectable } from "./selectable";
import { Label } from "./text";

const blockHeight = 224;

/** A selectable snippet. Long logs start at the latest lines. Copy always uses the source. */
export function CodeBlock(props: {
  title: string;
  code: string;
  copyLabel: string;
  tailLines?: number;
}) {
  const c = colors();
  const expanded = signal(false);
  const preview = computed(() => {
    const full = props.code.trimEnd();
    const limit = Math.floor(props.tailLines ?? 0);
    const lines = limit > 0 ? full.split("\n") : [];
    const clipped = lines.length > limit && limit > 0;
    return {
      full,
      limit,
      count: lines.length,
      clipped,
      text: clipped ? lines.slice(-limit).join("\n") : full,
    };
  });

  return (
    <View style={{ gap: space[4] }}>
      <View style={{ ...row, gap: space[8] }}>
        <Label
          variant="small"
          tone="muted"
          weight={weight.medium}
          style={{ flex: 1 }}
        >
          {props.title}
        </Label>
        <CopyButton
          value={() => props.code}
          label={props.copyLabel}
          tooltip={props.copyLabel}
          iconOnly
          tone="ghost"
          size={control.sm}
        />
      </View>
      <Scroll style={{ maxHeight: blockHeight, backgroundColor: c().surface }}>
        <Selectable style={{ padding: space[12] }}>
          <Label variant="caption" mono>
            {expanded() ? preview().full : preview().text}
          </Label>
        </Selectable>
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
          onPress={() => expanded.set(!expanded())}
        />
      </If>
    </View>
  );
}
