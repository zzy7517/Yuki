import { Sound } from "nsh";

/**
 * A short chime, made here so the app ships no audio file. `Sound` plays it where the platform
 * can (`Sound.available`); everywhere else the call is a no-op.
 */
function chimeWav(): Uint8Array {
  const sampleRate = 8000;
  const samples = 960;
  const dataBytes = samples * 2;
  const bytes = new Uint8Array(44 + dataBytes);
  const view = new DataView(bytes.buffer);
  const text = (at: number, value: string): void => {
    for (let index = 0; index < value.length; index++) {
      bytes[at + index] = value.charCodeAt(index);
    }
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, dataBytes, true);
  const frequency = 880;
  for (let index = 0; index < samples; index++) {
    const envelope = 1 - index / samples;
    const sample =
      Math.sin((2 * Math.PI * frequency * index) / sampleRate) *
      envelope *
      0.35;
    view.setInt16(44 + index * 2, Math.round(sample * 32_767), true);
  }
  return bytes;
}

let loaded: Awaited<ReturnType<typeof Sound.load>> | undefined;
let loading: Promise<void> | undefined;

/** Plays the chime once. A platform with no audio, or a refused capability, stays quiet. */
export function playChime(): void {
  if (!loading) {
    loading = (async (): Promise<void> => {
      if (!(await Sound.available())) {
        return;
      }
      loaded = await Sound.load(chimeWav());
    })().catch(() => {
      loading = undefined;
    });
  }
  void loading.then(() => {
    try {
      loaded?.play({ volume: 0.4 });
    } catch {
      // A muted device, or a sound this platform will not play.
    }
  });
}
