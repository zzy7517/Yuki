import { Image, type JSX, signal, View } from "nsh";
import { defaults, swatches as inks } from "../../../assets/bloub/avatars.gen";
import { AvatarMotion } from "./motion";
import {
  expressions,
  shapes,
  swatches,
  finishes,
  bloubOf,
  bloubSeed,
  type Material,
  type Shape,
  type Expression,
  type Swatch,
} from "./catalog";
import { localizedText } from "../../i18n";
import {
  avatar,
  Button,
  colors,
  control,
  dialogWidth,
  focusRing,
  hint,
  Label,
  Modal,
  radius,
  row,
  Segmented,
  SmoothScroll,
  space,
} from "../../ui";

export function BloubButton(props: {
  phone: boolean;
  seed: string;
  disabled?: boolean;
  onPick: (seed: string) => void;
}): JSX.Element {
  const open = signal(false);
  return (
    <>
      <Button
        label={localizedText("Bloub avatar", "Bloub 头像")}
        size={props.phone ? control.touch : control.sm}
        disabled={props.disabled}
        onPress={() => {
          open.set(true);
        }}
      />
      <If when={open()}>
        <BloubPicker
          phone={props.phone}
          seed={props.seed}
          onClose={() => {
            open.set(false);
          }}
          onPick={props.onPick}
        />
      </If>
    </>
  );
}

function Thumbnail(props: { seed: string; size: number }): JSX.Element {
  return (
    <Image
      src={props.seed.slice("image:".length)}
      fadeDuration={0}
      accessibilityElementsHidden
      style={{ width: props.size, height: props.size }}
    />
  );
}

function BloubPicker(props: {
  seed: string;
  phone: boolean;
  onClose: () => void;
  onPick: (seed: string) => void;
}): JSX.Element {
  const c = colors();
  const initial = bloubOf(props.seed);
  const material = signal<Material>(initial?.material ?? "flat");
  const shape = signal<Shape>(initial?.shape ?? "cloud");
  const color = signal<Swatch | undefined>(initial?.color);
  const expression = signal<Expression>(initial?.expression ?? "natural");
  const current = (): Swatch => color() ?? defaults[shape()];
  const seed = (
    body: Shape = shape(),
    face: Expression = expression(),
  ): string =>
    bloubSeed({
      material: material(),
      shape: body,
      color: color() ?? defaults[body],
      expression: face,
    });
  const grid = { ...row, flexWrap: "wrap", gap: space[4] } as const;
  function tile(
    label: string,
    selected: () => boolean,
    pick: () => void,
    content: JSX.Element,
  ): JSX.Element {
    return (
      <View
        role="button"
        accessibilityLabel={label}
        accessibilityState={{ selected: selected() }}
        onPress={pick}
        tooltip={hint(label, c)}
        focusVisibleStyle={focusRing(c())}
        hoverStyle={{ backgroundColor: c().selectedSoft }}
        style={{
          width: control.touch,
          height: control.touch,
          borderRadius: radius.md,
          borderWidth: 1,
          borderColor: selected() ? c().ink : "transparent",
          backgroundColor: selected() ? c().selected : undefined,
          alignItems: "center",
          justifyContent: "center",
          cursor: "pointer",
        }}
      >
        {content}
      </View>
    );
  }
  return (
    <Modal
      title={localizedText("Bloub avatar", "Bloub 头像")}
      phone={props.phone}
      sheet={props.phone}
      modalFocus
      overPhoneNavigation
      width={dialogWidth.sm}
      onClose={props.onClose}
    >
      <View style={{ alignItems: "center", paddingVertical: space[8] }}>
        <AvatarMotion seed={seed()} size={space[64]} activity="think">
          <Thumbnail seed={seed()} size={space[64]} />
        </AvatarMotion>
      </View>
      <SmoothScroll
        style={{ flexShrink: 1 }}
        contentStyle={{ paddingHorizontal: space[16], gap: space[8] }}
      >
        <View style={{ alignItems: "center" }}>
          <Segmented<Material>
            options={finishes.map(([value, en, zh]) => ({
              value,
              label: localizedText(en, zh),
            }))}
            height={props.phone ? control.touch : control.lg}
            value={material()}
            onChange={(value) => {
              material.set(value);
            }}
          />
        </View>
        <Label variant="small" tone="muted">
          {localizedText("Shape", "造型")}
        </Label>
        <View style={grid}>
          <Each of={shapes}>
            {(entry) => {
              const [id, zh] = entry();
              return tile(
                localizedText(`Bloub ${id}`, zh),
                () => shape() === id,
                () => {
                  shape.set(id);
                },
                <Thumbnail seed={seed(id)} size={avatar.xl} />,
              );
            }}
          </Each>
        </View>
        <Label variant="small" tone="muted">
          {localizedText("Color", "颜色")}
        </Label>
        <View style={grid}>
          <Each of={swatches}>
            {(entry) => {
              const [id, zh] = entry();
              return tile(
                localizedText(`Bloub ${id}`, zh),
                () => current() === id,
                () => {
                  color.set(id);
                },
                <View
                  style={{
                    backgroundColor: inks[id],
                    width: avatar.md,
                    height: avatar.md,
                    borderRadius: radius.pill,
                  }}
                />,
              );
            }}
          </Each>
        </View>
        <Label variant="small" tone="muted">
          {localizedText("Expression", "表情")}
        </Label>
        <View style={grid}>
          <Each of={expressions}>
            {(entry) => {
              const [id, zh] = entry();
              return tile(
                localizedText(`Bloub ${id}`, zh),
                () => expression() === id,
                () => {
                  expression.set(id);
                },
                <Thumbnail seed={seed(shape(), id)} size={avatar.xl} />,
              );
            }}
          </Each>
        </View>
      </SmoothScroll>
      <View
        style={{
          ...row,
          padding: space[16],
          justifyContent: "flex-end",
          gap: space[8],
        }}
      >
        <Button
          label={localizedText("Cancel", "取消")}
          size={props.phone ? control.touch : control.md}
          tone="ghost"
          onPress={props.onClose}
        />
        <Button
          label={localizedText("Use avatar", "使用头像")}
          size={props.phone ? control.touch : control.md}
          tone="primary"
          onPress={() => {
            const next = seed();
            if (next !== props.seed) {
              props.onPick(next);
            }
            props.onClose();
          }}
        />
      </View>
    </Modal>
  );
}
