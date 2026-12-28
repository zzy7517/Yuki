import { materials } from "../../../assets/bloub/avatars.gen";

export const finishes = [
  ["flat", "Flat", "平面"],
  ["plush", "Plush", "毛绒"],
  ["sticker", "Sticker", "贴纸"],
  ["matrix", "Matrix", "矩阵"],
] as const;
export const shapes = [
  ["cloud", "云朵"],
  ["octopus", "章鱼"],
  ["ghost", "幽灵"],
  ["spark", "星芒"],
  ["flower", "花朵"],
  ["circle", "圆形"],
  ["triangle", "三角形"],
  ["diamond", "菱形"],
  ["squircle", "圆角方形"],
  ["capsule", "胶囊"],
  ["pentagon", "五边形"],
  ["hexagon", "六边形"],
  ["pebble", "鹅卵石"],
  ["droplet", "水滴"],
] as const;
export const swatches = [
  ["ink", "墨黑"],
  ["brown", "棕色"],
  ["red", "红色"],
  ["orange", "橙色"],
  ["amber", "琥珀色"],
  ["green", "绿色"],
  ["turquoise", "青色"],
  ["blue", "蓝色"],
  ["purple", "紫色"],
  ["pink", "粉色"],
  ["gray", "灰色"],
] as const;
export const expressions = [
  ["natural", "自然"],
  ["focus", "专注"],
  ["curious", "好奇"],
  ["unsure", "疑惑"],
  ["smile", "微笑"],
  ["surprise", "惊讶"],
  ["concern", "担心"],
  ["firm", "坚定"],
  ["drowsy", "困倦"],
] as const;

export type Material = (typeof finishes)[number][0];
export type Shape = (typeof shapes)[number][0];
export type Expression = (typeof expressions)[number][0];
export type Swatch = (typeof swatches)[number][0];
export interface Bloub {
  material: Material;
  shape: Shape;
  color: Swatch;
  expression: Expression;
}

// Both chunks end on Base64 boundaries. The host and older clients get a
// normal PNG, regardless of the material or the animation on this client.
const prefix = "image:data:image/png;base64,";
export function bloubSeed({
  material,
  shape,
  color,
  expression,
}: Bloub): string {
  const { palettes, faces } = materials[material];
  return prefix + palettes[color] + faces[shape][expression];
}

// Only exact local images animate. Check the palette first, before inspecting
// the potentially much larger payload of an arbitrary uploaded PNG.
const catalog = finishes.map(([material]) => {
  const { palettes, faces } = materials[material];
  const colors = new Map<string, Swatch>(
    swatches.map(([color]) => [palettes[color], color] as const),
  );
  const variants = new Map<string, Pick<Bloub, "shape" | "expression">>();
  for (const [shape] of shapes) {
    for (const [expression] of expressions) {
      variants.set(faces[shape][expression], { shape, expression });
    }
  }
  return {
    material,
    colors,
    variants,
    offset: prefix.length + palettes.blue.length,
  };
});

export function bloubOf(seed: string | undefined): Bloub | undefined {
  if (seed === undefined || !seed.startsWith(prefix)) {
    return undefined;
  }
  for (const { material, colors, variants, offset } of catalog) {
    const color = colors.get(seed.slice(prefix.length, offset));
    if (color) {
      const face = variants.get(seed.slice(offset));
      return face ? { ...face, material, color } : undefined;
    }
  }
  return undefined;
}
