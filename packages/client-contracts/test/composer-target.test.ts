import { describe, expect, it } from "vitest";
import { mentionedMembers } from "../src/composer-target";

const members = [
  { id: "alice", name: "Alice" },
  { id: "bob", name: "Bob" },
];

describe("mentionedMembers", () => {
  it("routes a mention the menu offered after fullwidth punctuation", () => {
    // The composer menu treats `；` and `：` as mention boundaries (composer-menu's `mentionAt`);
    // sending must reach the same conclusion, or the offered mention silently goes nowhere.
    expect(mentionedMembers("；@Alice", members)).toEqual(["alice"]);
    expect(mentionedMembers("：@Alice", members)).toEqual(["alice"]);
  });

  it("closes a mention on fullwidth punctuation after the name", () => {
    expect(mentionedMembers("@Alice；帮我看看", members)).toEqual(["alice"]);
    expect(mentionedMembers("@Alice：帮我看看", members)).toEqual(["alice"]);
  });

  it("still requires a boundary before the mention", () => {
    expect(mentionedMembers("x；@Alice", members)).toEqual(["alice"]);
    expect(mentionedMembers("x@Alice", members)).toEqual([]);
  });
});
