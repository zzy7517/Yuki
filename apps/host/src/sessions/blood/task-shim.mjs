// The broker atomically retargets this private socket link on Host takeover.
// Keep the ACP peer connected and let the existing relay reject in-flight calls
// on disconnect. Only subsequent calls may reach the replacement Host.
import { tsImport } from "tsx/esm/api";
import { createConnection } from "node:net";

const endpoint = process.argv[2];
if (!endpoint) {
  throw new Error("Missing task tool endpoint");
}
// ACP runs this from the project directory. Never apply that project's tsconfig.
const { relayLocalTools } = await tsImport("@yuki/mcp-bridge", {
  parentURL: import.meta.url,
  tsconfig: false,
});
const relay = await relayLocalTools(endpoint);
const socket = createConnection(relay.args.at(-1));
socket.on("error", () => {
  process.exitCode = 1;
});
socket.once("close", () => {
  void relay.close();
});
process.stdin.pipe(socket).pipe(process.stdout);
