#!/usr/bin/env node
/*
 * Local desktop browser-host companion entrypoint (`yuki-bootstrap --browser-agent`).
 * Runs `@yuki/browser-engine` over NDJSON stdio for Scenario B reverse registration.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import process from "node:process";
import { pathToFileURL } from "node:url";

async function loadTsImport() {
  try {
    const mod = await import("tsx/esm/api");
    return mod.tsImport;
  } catch {
    const hostPkg = new URL("../../../apps/host/package.json", import.meta.url);
    const req = createRequire(hostPkg);
    const resolved = req.resolve("tsx/esm/api");
    const mod = await import(pathToFileURL(resolved).href);
    return mod.tsImport;
  }
}

const tsImport = await loadTsImport();
const localCompanion = new URL("../src/companion.ts", import.meta.url);
const target = existsSync(localCompanion)
  ? "../src/companion.ts"
  : "@yuki/browser-engine/companion";
const mod = await tsImport(target, import.meta.url);
await mod.runBrowserCompanionCli(process.argv.slice(2));
