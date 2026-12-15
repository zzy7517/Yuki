import { expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, remove, startDaemon } from "./yard";

it("asks the selected remote installation for a side answer and refuses unsupported ones", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-aside-"));
  const file = join(dir, "runtime.cjs");
  writeFileSync(
    file,
    `
    module.exports = ({ oar }) => [oar.defineRuntime({
      id:"acp.aside",
      sessionCapabilities: () => ({ sideQuestion:true }),
      installation: async () => ({kind:"available",via:"executable",command:"remote"}),
      sideQuestion: async (installation, options) => ({
        kind:"ok",
        answer:[installation.command, options.cwd, options.sessionId, options.question, options.model].join("#")
      }),
      session() { throw new Error("Side questions cannot open the main session"); }
    })];
  `,
  );
  const daemon = await startDaemon({
    scripted: false,
    extraArgs: ["--with-runtimes", file],
  });
  try {
    const client = await Client.open(daemon.paths.socket);
    try {
      const params = {
        sessionId: "thread",
        cwd: dir,
        question: "Plan?",
        model: "quick",
        installation: { command: "wrong" },
      };
      expect(
        await client.ask("session.sideQuestion", {
          ...params,
          runtimeId: "acp.aside",
        }),
      ).toEqual({
        kind: "ok",
        answer: ["remote", dir, "thread", "Plan?", "quick"].join("#"),
      });
      await client.refuse("session.sideQuestion", {
        ...params,
        runtimeId: "acp.unknown",
      });
    } finally {
      client.end();
    }
  } finally {
    await daemon.stop("SIGKILL");
    remove(daemon);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
