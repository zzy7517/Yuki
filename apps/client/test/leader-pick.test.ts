import { expect, test } from "nsh/test";
import { repickLeader } from "../src/services/leader";

// When a form picks its Leader again (`repickLeader`): a choice the person made stands while the
// agent can run on the machine; one made for them gives way when what the device remembered
// arrives after it.

const agents = [
  { id: "a-ada", name: "Ada" },
  { id: "a-op", name: "Opie" },
];

test("nothing chosen, or the chosen one gone from the machine: picked again, whoever chose it", () => {
  expect(repickLeader(undefined, false, agents, false)).toBe(true);
  expect(repickLeader(undefined, true, agents, false)).toBe(true);
  expect(repickLeader("a-ben", false, agents, false)).toBe(true);
  expect(repickLeader("a-ben", true, agents, true)).toBe(true);
});

test("the device's memory arriving after an automatic pick makes the form pick again", () => {
  expect(repickLeader("a-ada", false, agents, true)).toBe(true);
});

test("an automatic pick stands while the memory says nothing new", () => {
  expect(repickLeader("a-ada", false, agents, false)).toBe(false);
});

test("a choice the person made stands, even when the memory arrives after it", () => {
  expect(repickLeader("a-ada", true, agents, true)).toBe(false);
  expect(repickLeader("a-op", true, agents, true)).toBe(false);
});
