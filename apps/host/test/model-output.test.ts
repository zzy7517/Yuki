import { expect, it } from "vitest";
import { extractJsonObject } from "../src/plugins/model-output";

it("extracts review data from prose or the first fenced block", () => {
  expect(extractJsonObject('Summary {"items":[{"id":3}]} done')).toEqual({
    items: [{ id: 3 }],
  });
  expect(extractJsonObject('ignore {} ```JSON\n{"ok":true}\n``` {}')).toEqual({
    ok: true,
  });
});

it("leaves missing and malformed review data to the caller", () => {
  expect(extractJsonObject("no data")).toBeNull();
  expect(extractJsonObject('{"items":oops}')).toBeNull();
});
