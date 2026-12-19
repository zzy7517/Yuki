import { expect, it } from "vitest";
import { layerIssue, linuxDistribution } from "../src/layerfs/checks";

it("chooses guidance from the execution machine's release, never a command from the file", () => {
  expect(
    linuxDistribution('NAME="Rocky Linux"\nID="rocky"\nVERSION_ID="9.7"'),
  ).toEqual({ system: "Rocky Linux 9.7", manager: "dnf" });
  expect(linuxDistribution('ID=ubuntu\nVERSION_ID="24.04"')).toEqual({
    system: "Ubuntu 24.04",
    manager: "apt",
  });
  expect(
    linuxDistribution('ID=unknown\nID_LIKE=rhel\nVERSION_ID="$(echo bad)"'),
  ).toEqual({ system: "Linux" });
});
it("separates host restrictions from a missing or inaccessible FUSE helper and device", () => {
  const base = { system: "Linux", helper: "ready", device: true } as const;
  expect(layerIssue(base)).toBeUndefined();
  expect(layerIssue({ ...base, helper: "missing" })).toBe("needsFuse");
  expect(layerIssue({ ...base, helper: "permissions" })).toBe("needsFuse");
  expect(layerIssue({ ...base, device: false })).toBe("needsFuse");
  expect(layerIssue({ ...base, block: "disk", helper: "missing" })).toBe(
    "unsupported",
  );
  expect(layerIssue({ system: "macOS" })).toBeUndefined();
});
