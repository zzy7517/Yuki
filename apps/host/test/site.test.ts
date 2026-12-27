/*
 * What the port answers that is not the socket: a built web client, served at every path of the
 * app, as the browser can take it, and nothing from outside its directory.
 */
import { expectPresent } from "../../../test/expect-present";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSite } from "../src/http";

const PAGE = "<!doctype html><title>Yuki</title>";

/**
 * A built client's directory, as `nsh package` writes it: the page and the manifest under their own
 * names, the rest named by what it holds, and a compressed copy (`.br`, `.gz`) beside each.
 */
function site(): string {
  const dir = mkdtempSync(join(tmpdir(), "yuki-site-"));
  const file = (path: string, body: string, compressed = true): void => {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
    if (compressed) {
      writeFileSync(`${join(dir, path)}.br`, `brotli of: ${body}`);
      writeFileSync(`${join(dir, path)}.gz`, `gzip of: ${body}`);
    }
  };
  writeFileSync(join(dir, "index.html"), PAGE);
  writeFileSync(join(dir, "manifest.webmanifest"), '{"name":"Yuki"}');
  file("app.70e0c8c17b.js", "console.log('app')");
  file("browser.de8aa0f5a1/address.js", "export const address = 1;");
  file("assets/fonts/Inter.693b77d4f3.woff2", "wOF2");
  // A file the build wrote no compressed copy of, and one under a name of its own.
  file("assets/theme.css", "body{}", false);
  file("assets/logo.svg", "<svg/>", false);
  mkdirSync(join(dir, "assets", "plain"));
  writeFileSync(join(dir, "assets", "plain", "readme.txt"), "no hash here");
  return dir;
}

/** What the site answers to one request. */
async function answer(
  site: ReturnType<typeof createSite>,
  path: string,
  init: RequestInit = {},
): Promise<{
  status: number;
  type: string | null;
  body: string;
  headers: Headers;
}> {
  const response = expectPresent(
    await site(new Request(`http://127.0.0.1:8788${path}`, init)),
  );
  return {
    status: response.status,
    type: response.headers.get("content-type"),
    body: await response.text(),
    headers: response.headers,
  };
}

const takes = (...encodings: string[]): RequestInit => ({
  headers: { "accept-encoding": encodings.join(", ") },
});

describe("a built web client on the port", () => {
  it("is served at every path of the app, and its files with their types", async () => {
    const dir = site();
    try {
      const served = createSite({ dir, version: "0.1.0" });
      expect(await answer(served, "/")).toMatchObject({
        status: 200,
        type: "text/html; charset=utf-8",
        body: PAGE,
      });
      // The page is served at every path of the app: its routes are its own.
      expect(await answer(served, "/conversations/abc")).toMatchObject({
        status: 200,
        body: PAGE,
      });
      expect(await answer(served, "/agents/Ada%20L./edit")).toMatchObject({
        status: 200,
        body: PAGE,
      });
      expect(await answer(served, "/app.70e0c8c17b.js")).toMatchObject({
        status: 200,
        type: "text/javascript; charset=utf-8",
        body: "console.log('app')",
      });
      expect(await answer(served, "/assets/theme.css")).toMatchObject({
        type: "text/css; charset=utf-8",
      });
      expect(
        await answer(served, "/assets/fonts/Inter.693b77d4f3.woff2"),
      ).toMatchObject({ type: "font/woff2" });
      expect(await answer(served, "/assets/logo.svg")).toMatchObject({
        type: "image/svg+xml",
      });
      // A browser that can install the page as an app reads its manifest as one.
      expect(await answer(served, "/manifest.webmanifest")).toMatchObject({
        status: 200,
        type: "application/manifest+json",
        body: '{"name":"Yuki"}',
      });
      const head = await served(
        new Request("http://127.0.0.1:8788/", { method: "HEAD" }),
      );
      expect(head?.headers.get("cache-control")).toBe("no-cache");
      expect(await head?.text()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is served compressed to a browser that takes it, in the order it names", async () => {
    const dir = site();
    try {
      const served = createSite({ dir, version: "0.1.0" });
      const app = "/app.70e0c8c17b.js";
      // The engine is a large WebAssembly file: the compressed copy is what makes a load short.
      // A browser names gzip first and takes brotli all the same: it is sent the smallest it takes.
      const br = await answer(served, app, takes("gzip, deflate, br, zstd"));
      expect(br.status).toBe(200);
      expect(br.headers.get("content-encoding")).toBe("br");
      expect(br.body).toBe("brotli of: console.log('app')");
      expect(br.headers.get("vary")).toBe("accept-encoding");
      expect(br.headers.get("content-type")).toBe(
        "text/javascript; charset=utf-8",
      );
      expect((await answer(served, app, takes("*"))).body).toBe(
        "brotli of: console.log('app')",
      );
      // Only what it takes: a coding it refuses (`q=0`) is not sent.
      expect(
        (await answer(served, app, takes("gzip"))).headers.get(
          "content-encoding",
        ),
      ).toBe("gzip");
      expect((await answer(served, app, takes("br;q=0, gzip"))).body).toBe(
        "gzip of: console.log('app')",
      );
      expect(
        (await answer(served, app, takes("deflate, br;q=0, gzip;q=0"))).body,
      ).toBe("console.log('app')");
      // One that takes nothing compressed, and a request that says nothing (not a browser's), get
      // the file.
      expect((await answer(served, app, takes("identity"))).body).toBe(
        "console.log('app')",
      );
      expect(
        (await answer(served, app)).headers.get("content-encoding"),
      ).toBeNull();
      // A file with no compressed copy is served as it is, and `HEAD` says what `GET` would send.
      expect(
        (await answer(served, "/assets/theme.css", takes("br"))).body,
      ).toBe("body{}");
      const head = expectPresent(
        await served(
          new Request(`http://127.0.0.1:8788${app}`, {
            method: "HEAD",
            ...takes("br"),
          }),
        ),
      );
      expect(head.headers.get("content-encoding")).toBe("br");
      expect(await head.text()).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a file named by what it holds for good, and asks about the rest each time", async () => {
    const dir = site();
    try {
      const served = createSite({ dir, version: "0.1.0" });
      const kept = "public, max-age=31536000, immutable";
      // The build names what it writes by a hash of its content: it is never rewritten under
      // that name, so a browser need not ask again. In a file's name, or in its directory's.
      for (const path of [
        "/app.70e0c8c17b.js",
        "/browser.de8aa0f5a1/address.js",
        "/assets/fonts/Inter.693b77d4f3.woff2",
      ]) {
        expect(
          (await answer(served, path)).headers.get("cache-control"),
          path,
        ).toBe(kept);
      }
      // The page and the manifest are asked about every time: nothing is an hour stale. The host
      // says when the copy a browser holds is still the one on disk, and sends nothing then.
      const page = await answer(served, "/");
      expect(page.headers.get("cache-control")).toBe("no-cache");
      const etag = expectPresent(page.headers.get("etag"));
      expect(etag).toMatch(/^"\d+-\d+"$/u);
      const again = expectPresent(
        await served(
          new Request("http://127.0.0.1:8788/", {
            headers: { "if-none-match": etag },
          }),
        ),
      );
      expect(again.status).toBe(304);
      expect(await again.text()).toBe("");
      expect(
        (await answer(served, "/manifest.webmanifest")).headers.get(
          "cache-control",
        ),
      ).toBe("no-cache");
      // Ten letters that are not a hash (a word) name nothing.
      expect(
        (await answer(served, "/assets/plain/readme.txt")).headers.get(
          "cache-control",
        ),
      ).toBe("no-cache");
      // The page is asked about every time at every route of the app, whatever the route is named:
      // a route whose name looks like a hash is still the page, which a new build rewrites.
      for (const path of ["/conversations/abc", "/conversations/0123456789"]) {
        expect(
          (await answer(served, path)).headers.get("cache-control"),
          path,
        ).toBe("no-cache");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("serves nothing from outside the site, and nothing that is not a file", async () => {
    const dir = site();
    try {
      const served = createSite({ dir, version: "0.1.0" });
      // What is not a file and looks like one is not found.
      expect((await answer(served, "/assets/missing.js")).status).toBe(404);
      expect((await answer(served, "/assets/missing.js.gz")).status).toBe(404);
      // A path that climbs out of the site's directory reaches nothing: it is not a route (which
      // would be the page), and not a file from somewhere else.
      for (const path of [
        "/../secret.txt",
        "/..%2fsecret.txt",
        "/%2e%2e/secret.txt",
        "/assets/..%2f..%2fsecret.txt",
      ]) {
        expect([403, 404], path).toContain((await answer(served, path)).status);
      }
      // Only reads are answered: the port says not found to the rest.
      expect(
        await served(new Request("http://127.0.0.1:8788/", { method: "POST" })),
      ).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("says whether the host is up and what it is, with no client built", async () => {
    const bare = createSite({ version: "0.1.0" });
    expect(await answer(bare, "/up")).toMatchObject({
      status: 200,
      type: "text/plain; charset=utf-8",
      body: "ok\n",
    });
    expect(await answer(bare, "/version")).toMatchObject({
      status: 200,
      type: "application/json",
      body: JSON.stringify({ name: "yuki", version: "0.1.0" }),
    });
    expect(await answer(bare, "/upgrade/status")).toMatchObject({
      status: 204,
      body: "",
    });
    expect(await bare(new Request("http://127.0.0.1:8788/"))).toBeUndefined();
  });
});
