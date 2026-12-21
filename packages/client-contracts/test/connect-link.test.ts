import { describe, expect, it } from "vitest";
import { parseConnectLink } from "../src/connect-link";

describe("parseConnectLink", () => {
  it("reads a yuki connect link", () => {
    expect(
      parseConnectLink(
        "yuki://connect?address=http://127.0.0.1:8788&token=abc",
      ),
    ).toEqual({ address: "http://127.0.0.1:8788", token: "abc" });
  });

  it("does not read another scheme", () => {
    expect(
      parseConnectLink("eta://connect?address=http://127.0.0.1:8788&token=abc"),
    ).toBeUndefined();
  });
});
