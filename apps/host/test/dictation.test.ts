import { expect, it } from "vitest";
import type { Runtime } from "@botiverse/oar";
import { World, registryOf, runtimeOf } from "./world";
import { validRecording } from "@yuki/runtimes";

const wav = Buffer.from(
  "524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000",
  "hex",
);
const data = wav.toString("base64");
it("checks WAV data and refuses other sample rates and malformed base64 before sending", () => {
  expect(validRecording(data)).toBe(true);
  const wrong = Buffer.from(wav);
  wrong.writeUInt32LE(44_100, 24);
  expect(validRecording(wrong.toString("base64"))).toBe(false);
  expect(validRecording(`${data} `)).toBe(false);
  expect(validRecording("AAAA")).toBe(false);
});
it("uses only the selected recognizer and never starts a chat turn", async () => {
  const sent: string[] = [];
  const runtime: Runtime = {
    ...runtimeOf("claude", async () => {
      sent.push("turn");
    }),
    dictation: {
      sources: async () => ({
        kind: "ok",
        maxDurationSeconds: 60,
        maxAudioBytes: 1_920_044,
        sources: [
          {
            id: "offline",
            location: "host-local",
            displayName: "Offline",
            state: "ready",
          },
        ],
      }),
      transcribe: async (_, input) => {
        sent.push(`${input.source.id}-${input.source.location}`);
        return { kind: "ok", text: "draft" };
      },
    },
  };
  const world = await World.start({ runtimes: registryOf(runtime) });
  try {
    const { agent, conversation } = await world.chat();
    const read = (args: Record<string, string>) =>
      world.call("conversations", "dictation", {
        agentId: agent.id,
        conversationId: conversation.id,
        ...args,
      });
    expect(await read({})).toMatchObject({
      kind: "ok",
      sources: [{ id: "offline" }],
    });
    expect(
      await read({ data: "bad", location: "cloud", id: "cloud" }),
    ).toMatchObject({ code: "invalid_audio" });
    await expect(
      read({ agentId: "other", data, id: "offline", location: "host-local" }),
    ).rejects.toThrow();
    expect(sent).toEqual([]);
    expect(await read({ data, id: "offline", location: "host-local" })).toEqual(
      { kind: "ok", text: "draft" },
    );
    expect(sent).toEqual(["offline-host-local"]);
  } finally {
    await world.stop();
  }
});
