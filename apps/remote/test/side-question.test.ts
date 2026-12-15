import { expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, remove, startDaemon } from "./yard";

it("uses the selected remote workspace for discovery, dictation and side answers without opening a session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yuki-aside-"));
  const file = join(dir, "runtime.cjs");
  writeFileSync(
    file,
    `
    const inventory = kind => async (installation,{cwd})=>({
      kind:"ok", partial:false, view:"all", observedAt:new Date().toISOString(),
      items:[{name:kind,description:cwd}]
    });
    module.exports = ({ oar }) => [oar.defineRuntime({
      id:"acp.aside",
      sessionCapabilities: () => ({ sideQuestion:true }),
      installation: async () => ({kind:"available",via:"executable",command:"remote"}),
      skills:inventory("skills"),
      commands:inventory("commands"),
      tools:inventory("tools"),
      mcpServers:inventory("mcpServers"),
      dictation:{
        sources:async()=>({kind:"ok",sources:[{id:"offline",location:"host-local",displayName:"Offline",state:"ready"}],maxDurationSeconds:30,maxAudioBytes:960044}),
        transcribe:async (_,options)=>({kind:"ok",text:[options.cwd,options.source.id,options.wav.byteLength].join("#")})
      },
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
      const runtimeId = "acp.aside";
      const remote = await client.ask<{ installation: unknown }>(
        "runtime.inventory",
        { runtimeId },
      );
      for (const kind of ["commands", "skills", "mcpServers", "tools"]) {
        expect(
          await client.ask("runtime." + kind, {
            runtimeId,
            installation: remote.installation,
            cwd: dir,
          }),
        ).toMatchObject({
          kind: "ok",
          items: [{ name: kind, description: dir }],
        });
      }
      const dictate = (input: unknown) =>
        client.ask("runtime.dictation", { runtimeId, cwd: dir, input });
      expect(await dictate({ kind: "sources" })).toMatchObject({
        sources: [{ id: "offline" }],
      });
      const request = {
        kind: "transcribe",
        id: "offline",
        location: "host-local",
      };
      expect(await dictate({ ...request, data: "invalid" })).toEqual({
        kind: "unavailable",
        code: "invalid_audio",
      });
      const wav = Buffer.from(
        "524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000",
        "hex",
      );
      expect(
        await dictate({ ...request, data: wav.toString("base64") }),
      ).toEqual({ kind: "ok", text: [dir, "offline", wav.length].join("#") });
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
