import { expect, open, test } from "nsh/test";
const fixture = "./fixtures/layerfs.tsx";
test("installs only on the selected machine and leaves offline SSH hosts alone", async () => {
  const app = await open(fixture, {
    platform: "macos",
    width: 1024,
    height: 850,
    locale: "en-US",
  });
  await app.waitFor("label:Install and enable");
  await app.waitFor("label:Enable LayerFS");
  await app.waitFor("text:Connect this machine to manage LayerFS");
  await app.waitFor(
    "text:Ask an administrator to install FUSE 3 and allow access to /dev/fuse",
  );
  await app.press("label:Install and enable");
  await app.waitFor("label:Disable LayerFS");
  expect(app.texts().join(" ")).toContain("layerfs.install local");
  await app.press("label:Disable LayerFS");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("layerfs.disable local"),
  );
  await app.press("label:Enable LayerFS >> nth=1");
  await app.waitUntil(() =>
    app.texts().join(" ").includes("layerfs.install dev"),
  );
  expect(app.texts().join(" ")).not.toContain("unreachable");
});
test("shows Chinese controls on a phone", async () => {
  const app = await open(fixture, {
    platform: "ios",
    width: 390,
    height: 890,
    locale: "zh-CN",
  });
  await app.waitFor("label:安装并启用");
  await app.press("label:安装并启用");
  await app.waitFor("label:停用 LayerFS");
});
