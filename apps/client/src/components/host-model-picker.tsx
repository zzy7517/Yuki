import type { JSX, ViewStyle } from "nsh";
import type { SelectItem } from "nsh/base";
import { uiText } from "../i18n";
import { useModels } from "../services/models";
import { control, LayoutSelect, space } from "../ui";

// Leave at least 336 points per model row after the menu's border and row insets.
const popupWidth = 352;

export function ModelSelect(props: {
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  /** Drawn as the caller's form draws its other fields, when it has an opinion. */
  triggerStyle?: ViewStyle;
  /** What there is to choose, where it is not the host's model services: a runtime's own
   * models, as NSH's `Select` lists them. Without it the host's models are the choice. */
  items?: readonly SelectItem[];
  /** It does not open, while a choice is being kept. */
  disabled?: boolean;
}): JSX.Element {
  const models = useModels();
  const items = (): SelectItem[] => {
    const given = props.items;
    const all: SelectItem[] = given
      ? [...given]
      : models().map((model) => ({
          value: model.id,
          title: model.name,
          group: model.provider,
        }));
    // A model no list names any more stays choosable, by its id, until another is chosen.
    if (props.value && !all.some((item) => item.value === props.value)) {
      all.unshift(
        given
          ? { value: props.value, title: props.value }
          : { value: props.value, title: props.value, group: "Current model" },
      );
    }
    return all;
  };
  return (
    <LayoutSelect
      accessibilityLabel={uiText("model")}
      disabled={props.disabled}
      items={items()}
      value={props.value || null}
      placeholder={props.placeholder ?? uiText("selectModel")}
      searchable
      searchPlaceholder={uiText("searchModels")}
      emptyText={uiText("noModelsMatch")}
      menuWidth={popupWidth}
      offset={space[2]}
      triggerStyle={props.triggerStyle}
      itemStyle={{ minHeight: control.md }}
      onChange={({ value }) => {
        props.onChange(value ?? "");
      }}
    />
  );
}
