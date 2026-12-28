import { expect, open, test } from "nsh/test";

const fixture = "./fixtures/channels-settings.tsx";

const callsOf = (app: Awaited<ReturnType<typeof open>>) =>
  app.texts().find((text) => text.startsWith("Calls:")) ?? "";

test("a channel row follows status, and remove asks before it deletes", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1280,
    height: 800,
    locale: "en-US",
  });
  await app.waitFor("text:Connecting · 2 dropped");
  await app.press("label:Mark connected");
  await app.waitFor("text:Connected · 3 dropped");
  expect(app.shows("text:Connecting · 2 dropped")).toBe(false);

  await app.press("label:Remove");
  await app.waitFor("text:Remove Desk?");
  await app.press("label:Cancel");
  expect(callsOf(app)).not.toContain("channels.remove");

  await app.press("label:Remove");
  await app.waitFor("text:Remove Desk?");
  await app.press("label:Remove >> nth=1");
  await app.waitUntil(() => callsOf(app).includes("channels.remove"));
  expect(callsOf(app)).toContain('"channelId":"ch-1"');
});

test("editing an account updates the host and keeps a blank token", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 390,
    height: 700,
    locale: "en-US",
  });
  await app.press("label:Edit");
  await app.waitFor("text:Edit account");
  await app.waitFor("label:Save");
  await app.type("label:Name", " plus");
  await app.press("label:Save");
  await app.waitUntil(() => callsOf(app).includes("channels.update"));
  const args = JSON.parse(
    callsOf(app).slice(
      callsOf(app).indexOf("channels.update") + "channels.update ".length,
    ),
  );
  expect(args.channelId).toBe("ch-1");
  expect(args.name).toBe("Desk plus");
  expect(args.allowedSenders).toEqual(["U1"]);
  expect(args.token).toBeUndefined();
  expect(args.appKey).toBeUndefined();
});

test("connect with no groups, approve the pairing and open the sender's free chat", async () => {
  const app = await open("./fixtures/channel-direct.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    locale: "en-US",
  });
  await app.press("label:Default agent");
  await app.press("label:Ada · claude");
  await app.press("label:Add account");
  await app.waitFor("label:Token");
  await app.type("label:Token", "mock");
  await app.press("label:Save");
  await app.press("label:Pair sender");
  await app.waitFor("text:YUKI-01A2B3C4DE");
  await app.waitFor("label:Allow 10482");
  await app.press("label:Deny access");
  await app.waitFor("label:Pair sender");
  expect(app.shows("label:Chat · 10482")).toBe(false);
  await app.press("label:Pair sender");
  await app.waitFor("label:Allow 10482");
  await app.press("label:Allow 10482");
  await app.press("label:Chat · 10482");
  await app.waitFor("text:ada-chat");
});
