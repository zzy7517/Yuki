#!/usr/bin/env node
/*
 * Forwarding shim for local desktop browser-host companion entrypoint (`yuki-bootstrap --browser-agent`).
 * Relocated to `packages/browser-engine/bin/browser-agent.mjs` (formerly `./src/browser-companion.ts`);
 * kept forwarding cleanly until Phase 5 deletion.
 */
import process from "node:process";
import { tsImport } from "tsx/esm/api";

const mod = await tsImport("@yuki/browser-engine/companion", import.meta.url);
await mod.runBrowserCompanionCli(process.argv.slice(2));
