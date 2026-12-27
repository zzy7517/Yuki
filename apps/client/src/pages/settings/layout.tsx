import { Label, row, space, weight } from "../../ui";
import { type JSX, type ViewStyle, View } from "nsh";

/** Comfortable reading column width for Settings forms and lists (includes 16px card margins). */
export const settingsColumnWidth = 768;

/** Wider reading column for operational panes such as host logs. */
export const settingsWideColumnWidth = 896;

/**
 * Centered reading column shared across Settings panes so forms and lists never stretch
 * across ultrawide desktop windows while staying full-bleed on phones.
 */
export function SettingsPageContainer(props: {
  phone?: boolean;
  wide?: boolean;
  testID?: string;
  style?: ViewStyle;
  children?: JSX.Element;
}): JSX.Element {
  return (
    <View
      testID={props.testID}
      style={{
        width: "100%",
        maxWidth:
          props.wide === true ? settingsWideColumnWidth : settingsColumnWidth,
        alignSelf: "center",
        paddingHorizontal: props.phone === true ? 0 : space[16],
        paddingTop: props.phone === true ? space[12] : space[16],
        paddingBottom: props.phone === true ? space[24] : space[32],
        ...props.style,
      }}
    >
      {props.children}
    </View>
  );
}

/**
 * Unified top-of-column heading for Settings panes: a `title`-scale heading with optional count,
 * one concise line of context underneath, and primary/utility actions aligned at the right end.
 */
export function SettingsPageHeader(props: {
  title: string;
  count?: string | number;
  description?: string;
  phone?: boolean;
  actions?: JSX.Element;
}): JSX.Element {
  return (
    <View
      style={{
        paddingHorizontal: space[16],
        paddingBottom: props.phone === true ? space[12] : space[16],
        gap: space[4],
        flexShrink: 0,
      }}
    >
      <View
        style={{
          ...row,
          alignItems: "center",
          justifyContent: "space-between",
          gap: space[12],
          flexWrap: "wrap",
        }}
      >
        <View
          style={{
            ...row,
            alignItems: "baseline",
            flex: 1,
            minWidth: 0,
            gap: space[8],
          }}
        >
          <Label variant="title" weight={weight.strong} lines={1}>
            {props.title}
          </Label>
          <If when={props.count !== undefined}>
            <Label variant="small" tone="muted" lines={1}>
              {props.count}
            </Label>
          </If>
        </View>
        <If when={props.actions}>
          <View style={{ ...row, gap: space[8], flexShrink: 0 }}>
            {props.actions}
          </View>
        </If>
      </View>
      <If when={props.description}>
        <Label variant="small" tone="muted">
          {props.description}
        </Label>
      </If>
    </View>
  );
}
