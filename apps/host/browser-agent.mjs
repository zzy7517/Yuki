#!/usr/bin/env node
/*
 * Local desktop browser-host companion entrypoint (`yuki-bootstrap --browser-agent`).
 * Runs `@yuki/browser-engine` over NDJSON stdio for Scenario B reverse registration.
 */
import process from "node:process";
import { tsImport } from "tsx/esm/api";

const mod = await tsImport("./src/browser-companion.ts", import.meta.url);
await mod.runBrowserCompanionCli(process.argv.slice(2));
