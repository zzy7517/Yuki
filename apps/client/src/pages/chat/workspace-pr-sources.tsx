import {
  reviewSourceLabel,
  type PullRequestReviewSnapshot,
} from "@yuki/client-contracts";
import { type JSX, Scroll, View } from "nsh";
import { uiText } from "../../i18n";
import { Button, control, grow, Label, row, space } from "../../ui";
import { openReview } from "./workspace-checks-header";

export function PullReviewSources(props: {
  snapshot: PullRequestReviewSnapshot;
}): JSX.Element {
  return (
    <View
      style={{
        flexShrink: 0,
        paddingHorizontal: space[8],
        paddingVertical: space[4],
      }}
    >
      <Scroll
        horizontal
        scrollbar={false}
        contentStyle={{ ...row, gap: space[4] }}
      >
        <Each of={props.snapshot.sources} key={(source) => source.url}>
          {(source) => (
            <Button
              label={`${reviewSourceLabel(source().url)} · ${source().headSha.slice(0, 7)}`}
              tooltip={uiText("workspacePrExternal")}
              size={control.md}
              tone="plain"
              labelVariant="caption"
              onPress={() => {
                openReview(source().url);
              }}
            />
          )}
        </Each>
      </Scroll>
    </View>
  );
}

export function PullReviewLoading(props: {
  failure: string | undefined;
  retry: () => void;
}): JSX.Element {
  return (
    <View
      style={{
        ...grow,
        alignItems: "center",
        justifyContent: "center",
        padding: space[16],
        gap: space[12],
      }}
    >
      <Label variant="small" tone="mutedInk">
        {props.failure ?? uiText("reviewPrLoading")}
      </Label>
      <If when={props.failure}>
        <Button
          testID="review-pr-retry"
          label={uiText("retry")}
          tone="plain"
          size={control.md}
          onPress={props.retry}
        />
      </If>
    </View>
  );
}
