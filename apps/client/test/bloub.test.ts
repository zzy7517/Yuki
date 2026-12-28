import { expect, test } from "nsh/test";
import {
  bloubOf,
  bloubSeed,
  shapes,
  expressions,
  swatches,
  finishes,
} from "../src/components/bloub/catalog";
import { materials } from "../assets/bloub/avatars.gen";
import { avatarOf, imageSeed } from "../src/components/avatar-custom";

for (const [material] of finishes) {
  test(`Bloub ${material} round-trips every choice as a normal PNG`, () => {
    let count = 0;
    for (const [shape] of shapes) {
      for (const [expression] of expressions) {
        for (const [color] of swatches) {
          const choice = { material, shape, expression, color };
          const seed = bloubSeed(choice);
          expect(avatarOf(seed).kind).toBe("image");
          expect(bloubOf(seed)).toEqual(choice);
          count++;
        }
      }
    }
    expect(count).toBe(1386);
  });
}

test("Bloub leaves unrelated pictures and mismatched material chunks alone", () => {
  expect(bloubOf(imageSeed("data:image/png;base64,AAEC"))).toBe(undefined);
  const mismatched =
    materials.plush.palettes.blue + materials.matrix.faces.cloud.smile;
  expect(bloubOf(imageSeed(`data:image/png;base64,${mismatched}`))).toBe(
    undefined,
  );
});
