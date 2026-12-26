import { expect, open, test } from "nsh/test";

test("keeps the preview on cancel and replaces it after stored data changes", async () => {
  const app = await open("./fixtures/artifacts.tsx", {
    platform: "web",
    clock: {},
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/interactive",
  });
  const preview = "id:artifact-webview-html >> label:Latency Dashboard";
  const inspect = async () => {
    await app.press(
      "id:center-artifact-view-art-dash >> label:Artifact actions",
    );
    await app.waitFor("text:Stored data");
    await app.press("text:Stored data");
    await app.waitFor("label:Documents");
  };
  const close = async () => {
    await app.press("label:Stored data >> label:Close");
    await app.waitUntil(() => !app.shows("label:Stored data"));
    await app.waitFor(preview);
  };
  try {
    await app.waitFor("id:desktop-sidebar >> label:Artifacts");
    await app.press("id:desktop-sidebar >> label:Artifacts");
    await app.waitFor("id:artifact-library-row-art-dash");
    await app.press(
      "id:artifact-library-row-art-dash >> label:Latency Dashboard v1",
    );
    await app.waitFor(preview);
    await inspect();
    await app.press("label:Clear Key-value pairs");
    await app.press("label:Cancel");
    expect(app.shows(preview)).toBe(true);
    await close();

    await inspect();
    await app.press("label:Clear Key-value pairs");
    await app.press("label:Delete >> nth=1");
    await app.waitFor("text:No entries");
    expect(app.shows(preview)).toBe(false);
    await close();

    await inspect();
    await app.press("label:Documents");
    await app.waitFor("text:notes/first");
    await app.press("label:Edit");
    await app.clear("label:JSON value");
    await app.type("label:JSON value", "[]");
    await app.press("label:Save");
    await app.waitFor(
      "text:Enter a valid JSON value. A document must be an object.",
    );
    expect(app.shows(preview)).toBe(true);
    await app.clear("label:JSON value");
    await app.type("label:JSON value", '{"name":"updated"}');
    await app.press("label:Save");
    await app.waitFor('text:{"name":"updated"}');
    expect(app.shows(preview)).toBe(false);
    await close();
  } finally {
    app.dispose();
  }
});

test("reads a companion file and edits stored data through declared operations", async () => {
  const app = await open("./fixtures/artifacts.tsx", {
    platform: "web",
    width: 1440,
    height: 900,
    locale: "en-US",
    urlScheme: "yuki://fixture/interactive",
  });
  const calls = () => app.texts().flatMap((text) => text.split("\n"));
  try {
    await app.waitFor("id:desktop-sidebar >> label:Artifacts");
    await app.press("id:desktop-sidebar >> label:Artifacts");
    await app.waitFor("label:New from template");
    await app.press("label:New from template");
    await app.waitFor("text:Whiteboard");
    await app.press("text:Whiteboard");
    const viewer = "id:center-artifact-view-art-starter";
    await app.waitFor(viewer);
    await app.press(viewer + " >> text:Source");
    await app.waitFor("text:styles.css");
    await app.press("text:styles.css");
    await app.waitFor("text:body{margin:0}");
    expect(
      calls().some(
        (line) =>
          line.startsWith("artifacts.readSource ") &&
          line.includes('"path":"styles.css"'),
      ),
    ).toBe(true);
    await app.press(viewer + " >> label:Artifact actions");
    await app.waitFor("text:Stored data");
    await app.press("text:Stored data");
    await app.waitFor("text:Version files");
    await app.waitFor("text:color");
    await app.press("label:Add entry");
    await app.waitFor("label:Key");
    await app.type("label:Key", "color");
    await app.press("label:Save");
    await app.waitFor("text:This entry already exists. Edit it from the list.");
    expect(calls().some((line) => line.startsWith("artifacts.kvSet "))).toBe(
      false,
    );
    await app.press("label:Cancel");
    await app.press("label:Edit");
    await app.waitFor("label:JSON value");
    await app.clear("label:JSON value");
    await app.type("label:JSON value", '"green"');
    await app.press("label:Save");
    await app.waitFor('text:"green"');
    await app.press("label:Clear Key-value pairs");
    await app.waitFor(
      "text:This permanently removes the selected data across all versions.",
    );
    await app.press("label:Delete >> nth=1");
    await app.waitFor("text:No entries");
    await app.waitFor("label:Documents");
    await app.press("label:Documents");
    await app.waitFor("text:notes/first");
    await app.press("label:Edit");
    await app.waitFor("label:JSON value");
    await app.clear("label:JSON value");
    await app.type("label:JSON value", "[]");
    await app.press("label:Save");
    await app.waitFor(
      "text:Enter a valid JSON value. A document must be an object.",
    );
    await app.clear("label:JSON value");
    await app.type("label:JSON value", '{"name":"second"}');
    await app.press("label:Save");
    await app.waitUntil(() =>
      calls().some(
        (line) =>
          line.startsWith("artifacts.data ") &&
          line.includes('"name":"second"') &&
          line.includes('"expectedRevision":1'),
      ),
    );
    await app.waitFor("label:Clear Documents");
    await app.press("label:Clear Documents");
    await app.waitFor(
      "text:This permanently removes the selected data across all versions.",
    );
    await app.press("label:Cancel");
    expect(calls().some((line) => line.includes('"action":"clear"'))).toBe(
      false,
    );
  } finally {
    app.dispose();
  }
});
