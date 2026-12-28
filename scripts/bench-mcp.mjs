/** Linux only. Alternate independent starts against one local Unix socket. */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { text } from "node:stream/consumers";

const root = resolve(import.meta.dirname, "..");
const home = await mkdtemp(join(tmpdir(), "yuki-mcp-"));
const endpoint = join(home, "mcp.sock");
const listener = createServer({ allowHalfOpen: true });
const programs = {
  node: [
    process.execPath,
    join(root, "packages/mcp-bridge/src/local-shim.mjs"),
  ],
  blood: [join(root, "native/dist/linux-x64/yuki-mcp")],
};

async function measure([cmd, ...args], payload) {
  const connected = once(listener, "connection");
  const start = performance.now();
  const child = spawn(cmd, [...args, endpoint], {
    cwd: home,
    env: { HOME: home },
    timeout: 10_000,
  });
  const exited = once(child, "close");
  const stopped = (async () => {
    await exited;
    throw new Error("shim exited early");
  })();
  let socket = null;
  try {
    [socket] = await Promise.race([connected, stopped]);
    const response = once(child.stdout, "data");
    child.stdin.write(`${payload}\r\n`);
    let request = "";
    socket.setEncoding("utf8");
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
      request += chunk;
      if (request.endsWith("\n")) {
        break;
      }
    }
    assert.equal(request, `${payload}\n`);
    const ack = '{"jsonrpc":"2.0","id":1,"result":{}}\n';
    socket.write(ack);
    const [first] = await Promise.race([response, stopped]);
    const ms = performance.now() - start;
    assert.equal(first.toString(), ack);
    const mem = await readFile(`/proc/${child.pid}/smaps_rollup`, "utf8");
    const rss = Number(/^Rss:\s+(\d+)/mu.exec(mem)[1]) / 1024;
    const pss = Number(/^Pss:\s+(\d+)/mu.exec(mem)[1]) / 1024;
    const tail = text(child.stdout);
    child.stdin.end(`  \n${payload}`);
    assert.equal(await text(socket), `${payload}\n`);
    socket.end(ack.repeat(16_384));
    assert.equal(await tail, ack.repeat(16_384));
    assert.deepEqual(await exited, [0, null]);
    return { ms, rss, pss };
  } finally {
    socket?.destroy();
    child.kill();
    await exited.catch(() => {});
  }
}

try {
  listener.listen(endpoint);
  await once(listener, "listening");
  const ping = '{"jsonrpc":"2.0","id":1,"method":"ping"}';
  const results = { node: [], blood: [] };
  for (let i = 0; i <= 30; i++) {
    for (const name of i % 2 ? ["node", "blood"] : ["blood", "node"]) {
      const result = await measure(programs[name], ping);
      if (i > 0) {
        results[name].push(result);
      }
    }
  }
  for (const [name, samples] of Object.entries(results)) {
    const stats = (key, p) =>
      samples
        .map((r) => r[key])
        .toSorted((a, b) => a - b)
        .at(Math.ceil(p * samples.length) - 1)
        .toFixed(2);
    console.log(name, {
      firstReplyMsP50: stats("ms", 0.5),
      firstReplyMsP95: stats("ms", 0.95),
      rssMiBP50: stats("rss", 0.5),
      pssMiBP50: stats("pss", 0.5),
    });
    await measure(
      programs[name],
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
        params: { text: "猫".repeat(350_000) },
      }),
    );
  }
} finally {
  listener.close();
  await rm(home, { recursive: true, force: true });
}
