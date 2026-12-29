/*
 * A host in a process of its own, for the tests that end it the way no stop is run for (killed,
 * as a crash or a `kill -9` would): started with what a yard's host is started with
 * (`sshyard.ts`), on a data directory of the test's, it connects to the lab and says so on its
 * output, and stays until it is ended. Run with the host's Node and its tsx:
 *   node <apps/host>/node_modules/tsx/dist/cli.mjs child-host.ts <facts.json>
 * where the facts are what the yard gives: `starting` (its `WorldOptions`, the fake `ssh` in its
 * `ssh`), `dataDir`, and `labHost`. The host's own entry (`main.ts`) is not used, since the fake
 * `ssh` is given to the host from inside the process only.
 */
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { scriptedRuntime } from "./fixtures/oar-free-testing";
import { type HostOptions, startHost } from "../src/host";

interface Facts {
  dataDir: string;
  ssh: NonNullable<HostOptions["ssh"]>;
  labHost: { host: string; port: number; username: string };
}

const facts = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as Facts;
// A runtime of the test's own, as a yard's host has: nothing real is ever asked of this machine.
const runtime = scriptedRuntime({
  id: "claude",
  brand: { name: "Claude Code", icon: null },
  turn: async () => undefined,
});
const host = await startHost({
  dataDir: facts.dataDir,
  port: 0,
  runtimes: {
    get: (id) => (id === runtime.id ? runtime : undefined),
    list: () => [runtime],
  },
  taskRuns: true,
  ssh: facts.ssh,
});
const { record } = host.ssh.add(facts.labHost);
host.ssh.connect(record.id);
for (;;) {
  const connection = host.ssh.view(record).connection;
  if (connection?.status === "connected") {
    break;
  }
  if (
    connection?.status === "auth-failed" ||
    connection?.status === "reconnection-failed" ||
    connection?.status === "error"
  ) {
    process.stdout.write(`ended ${connection.status}\n`);
    process.exit(1);
  }
  await sleep(50);
}
process.stdout.write(`connected ${record.id}\n`);
setInterval(() => undefined, 1000);
