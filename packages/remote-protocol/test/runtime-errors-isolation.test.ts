import { expect, it, vi } from "vitest";

vi.mock("@yuki/runtimes", () => {
  throw new Error("The codec must load without the runtime registry");
});

it("can restore remote errors without loading agent adapters", async () => {
  const { rebuildRemoteError, runtimeErrorData, UnsupportedOptionError } =
    await import("../src/runtime-errors");
  const error = new UnsupportedOptionError("placement", "unsupported");
  expect(
    rebuildRemoteError(error.message, runtimeErrorData(error)),
  ).toBeInstanceOf(UnsupportedOptionError);
});

it("recognizes a refusal created in another copy of the runtime contracts", async () => {
  const { UnsupportedOptionError } = await import("@yuki/runtimes/contracts");
  vi.resetModules();
  const { UnsupportedOptionError: ForeignError } = await import(
    "@yuki/runtimes/contracts"
  );
  expect(ForeignError).not.toBe(UnsupportedOptionError);
  expect(new ForeignError("placement", "unsupported")).toBeInstanceOf(
    UnsupportedOptionError,
  );
  expect({
    name: "UnsupportedOptionError",
    option: "placement",
  }).not.toBeInstanceOf(UnsupportedOptionError);
  expect(
    Object.assign(new Error("invalid refusal"), {
      name: "UnsupportedOptionError",
      option: 1,
    }),
  ).not.toBeInstanceOf(UnsupportedOptionError);
});
