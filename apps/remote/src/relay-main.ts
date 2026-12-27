/*
 * The relay's own entry, built apart (`scripts/remote.mjs`): `node yuki-remote-relay.cjs
 * connect [--root <dir>]`. It is the one command run for every connection of the host, and it
 * is to start in a few milliseconds and take little room, so it has none of the daemon in its
 * file: the framing, the paths, and the copying (`relay.ts`).
 */
import { runRelay } from "./relay";
import { paths } from "./self";

async function main(): Promise<void> {
  const root = process.argv.indexOf("--root");
  const timeout = process.argv.indexOf("--timeout-ms");
  const guard = process.argv.indexOf("--guard-ms");
  const silent = process.argv.indexOf("--silent-ms");
  const end = await runRelay({
    paths: paths(root === -1 ? undefined : process.argv[root + 1]),
    ...(timeout === -1 ? {} : { timeoutMs: Number(process.argv[timeout + 1]) }),
    ...(process.argv.includes("--no-guard")
      ? { guard: false }
      : guard === -1 && silent === -1
        ? {}
        : {
            guard: {
              ...(guard === -1
                ? {}
                : { intervalMs: Number(process.argv[guard + 1]) }),
              ...(silent === -1
                ? {}
                : { silentMs: Number(process.argv[silent + 1]) }),
            },
          }),
  });
  if (end.code !== 0 && !end.why.startsWith("refused")) {
    process.stderr.write(`yuki-remote connect: ${end.why}\n`);
  }
  process.exit(end.code);
}

void main();
