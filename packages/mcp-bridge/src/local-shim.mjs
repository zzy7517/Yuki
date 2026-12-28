/*
 * Local stdio MCP shim for runtimes that refuse `mcpServerCredentials` (such as
 * Antigravity, whose conversation database persists MCP `env` and `headers` in
 * plain text). The host listens on a private Unix socket or Windows named pipe
 * (`packages/mcp-bridge/src/local-bridge.ts`) and injects the Bearer token or env
 * secrets only on the host side; this process carries no secret in its
 * arguments or environment.
 *
 * Plain JavaScript using Node built-ins and the shared line reader, spawned with the host's `process.execPath`.
 */
import { runSocketShim } from "./socket-shim.mjs";

runSocketShim(process.argv[2] ?? "", "yuki local mcp shim");
