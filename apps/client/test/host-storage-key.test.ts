import { expect, test } from "nsh/test";
import { hostStorageKey } from "../src/services/host-storage-key";

test("hostStorageKey scopes by origin and appends a sha256 token fingerprint without exposing the raw token", () => {
  expect(
    hostStorageKey("yuki.chat-preview.v1", {
      origin: "http://127.0.0.1:4317",
      token: "",
    }),
  ).toBe("yuki.chat-preview.v1:http://127.0.0.1:4317");

  const withToken = hostStorageKey("yuki.upgrade-restart", {
    origin: "http://127.0.0.1:4317",
    token: "secret-bearer-token",
  });
  expect(withToken).toBeDefined();
  expect(
    withToken?.startsWith("yuki.upgrade-restart:http://127.0.0.1:4317:"),
  ).toBe(true);
  expect(withToken?.includes("secret-bearer-token")).toBe(false);
  expect(
    hostStorageKey("yuki.upgrade-restart", {
      origin: "http://127.0.0.1:4317",
      token: "other-bearer-token",
    }),
  ).not.toBe(withToken);
});
