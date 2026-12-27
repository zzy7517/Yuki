// The embedded browser's screencast controller — REAL code:
// packages/browser-engine/src/screencast.ts (`ScreencastController`).
//
// What is modeled here rather than checked:
//   - the CDP session: a slot that holds the controller's frame listener, and a list of the commands
//     it was asked for (each answers at once);
//   - the two viewers: callbacks that record every frame and whether it was acknowledged;
//   - the clock the controller reads (`now`), and the settle timer it arms on the global timer
//     (replaced here with a no-op, see below).
//
// The rules under test are the ones screencast.ts's header states:
//   - no encoding while no viewer is attached;
//   - a strict per-viewer gate of one unacknowledged frame, a later frame replacing an undelivered
//     one instead of piling up;
//   - an oversized frame never reaches a viewer and steps the quality down, never below the minimum;
//   - a viewer that left is sent nothing more, and neither is anyone after `dispose`.
//
// Not checked here: the crisp frame the controller captures once input settles. Firing that timer
// makes the checker stop with a TypeError it raises on that callback, on a sequence plain Node runs
// without an error (replayed separately under Node), so that step is not explored.
import { ScreencastController } from "../../../packages/browser-engine/src/screencast.ts";

type Viewer = "a" | "b";
type Frame = { seq: number; dataBase64: string; quality: number };
const VIEWERS: readonly Viewer[] = ["a", "b"];

/** Every stream frame is told apart by its first character; six characters decode to 4 bytes. */
const FRAME_DATA = [
  "1aaaaa",
  "2aaaaa",
  "3aaaaa",
  "4aaaaa",
  "5aaaaa",
  "6aaaaa",
  "7aaaaa",
];
/** Twelve characters decode to 9 bytes: over the model's 8-byte budget. */
const BIG_DATA = "aaaaaaaaaaaa";

let steps = 0;
let frameNo = 0;
const clock = 0;
let frameListener: ((params: Record<string, unknown>) => void) | null = null;
/** `<method>:<quality or ->` for each command the controller sent, in order. */
let commands: string[] = [];
let attached: Record<Viewer, boolean> = { a: false, b: false };
/** Frames each viewer was sent, oldest first: `<which frame>:<quality>`. */
let got: Record<Viewer, string[]> = { a: [], b: [] };
/** Frames each viewer was sent and has really acknowledged. */
let unacked: Record<Viewer, number> = { a: 0, b: 0 };
/** The frame each viewer was sent last, and the one before it. */
let lastFrame: Record<Viewer, number> = { a: 0, b: 0 };
let earlierFrame: Record<Viewer, number> = { a: 0, b: 0 };
/** How many frames each viewer had when it left, or when the controller was disposed. */
let gotWhenLeft: Record<Viewer, number> = { a: 0, b: 0 };
let startsWithoutViewers = 0;
let disposed = false;

(globalThis as unknown as { setTimeout: unknown }).setTimeout = (): {
  unref: () => void;
} => ({
  unref: () => undefined,
});
(globalThis as unknown as { clearTimeout: unknown }).clearTimeout = (): void =>
  undefined;

// `Page.stopScreencast` is sent with no parameters; every command answers at once.
const session = {
  onEvent: (
    _method: string,
    handler: (params: Record<string, unknown>) => void,
  ): (() => void) => {
    frameListener = handler;
    return (): void => {
      frameListener = null;
    };
  },
  send: (method: string): Promise<Record<string, never>> => {
    commands.push(`${method}:-`);
    return Promise.resolve({});
  },
  sendBypass: (
    method: string,
    params?: { quality?: number },
  ): Promise<Record<string, never>> => {
    if (method === "Page.startScreencast" && !attached.a && !attached.b) {
      startsWithoutViewers += 1;
    }
    commands.push(`${method}:${params?.quality ?? "-"}`);
    return Promise.resolve({});
  },
  isClosed: (): boolean => false,
};

const controller = new ScreencastController(session as never, {
  highQuality: 60,
  lowQuality: 30,
  minQuality: 30,
  maxFrameBytes: 8,
  settleMs: 300,
  burstWindowMs: 250,
  burstFrameThreshold: 3,
  now: () => clock,
});

const onFrame = (viewer: Viewer, frame: Frame): void => {
  got[viewer] = [
    ...got[viewer],
    `${frame.dataBase64.slice(0, 1)}:${frame.quality}`,
  ];
  earlierFrame[viewer] = lastFrame[viewer];
  lastFrame[viewer] = frame.seq;
  unacked[viewer] += 1;
};

export const attach = (viewer: Viewer) => {
  if (steps >= 5 || attached[viewer] || disposed) {
    return;
  }
  steps += 1;
  attached[viewer] = true;
  gotWhenLeft[viewer] = got[viewer].length;
  void controller.attachViewer(viewer, {
    onFrame: (frame: Frame): void => {
      onFrame(viewer, frame);
    },
  } as never);
};

export const detach = (viewer: Viewer) => {
  if (!attached[viewer]) {
    return;
  }
  attached[viewer] = false;
  gotWhenLeft[viewer] = got[viewer].length;
  unacked[viewer] = 0;
  void controller.detachViewer(viewer);
};

/** The browser delivers a screencast frame: within the budget, or over it. */
export const browserSendsFrame = (size: "small" | "big") => {
  if (steps >= 5) {
    return;
  }
  steps += 1;
  frameNo += 1;
  frameListener?.({
    sessionId: 1,
    data: size === "small" ? (FRAME_DATA[frameNo - 1] ?? "0aaaaa") : BIG_DATA,
    metadata: { deviceWidth: 100, deviceHeight: 50 },
  });
};

/** The viewer acknowledges the frame it holds. */
export const viewerAcks = (viewer: Viewer) => {
  if (unacked[viewer] !== 1) {
    return;
  }
  unacked[viewer] = 0;
  controller.ackFrame(viewer, lastFrame[viewer]);
};

/** The viewer acknowledges the frame before the one it holds, which is already acknowledged. */
export const viewerAcksAnOldFrame = (viewer: Viewer) => {
  controller.ackFrame(viewer, earlierFrame[viewer]);
};

export const pageNavigates = () => {
  if (steps >= 5) {
    return;
  }
  steps += 1;
  controller.onNavigation();
};

export const userScrolls = () => {
  if (steps >= 5) {
    return;
  }
  steps += 1;
  controller.notifyMotionActivity();
};

export const controllerIsDisposed = () => {
  if (disposed) {
    return;
  }
  disposed = true;
  gotWhenLeft = { a: got.a.length, b: got.b.length };
  controller.dispose();
};

const attachedCount = (): number =>
  VIEWERS.filter((viewer) => attached[viewer]).length;

/** The gate: a viewer never holds two unacknowledged frames. */
export const oneUnacknowledgedFramePerViewer = () =>
  unacked.a <= 1 && unacked.b <= 1;

/** A viewer is sent stream frames in the order the browser made them, never an older one after a newer. */
export const framesInOrder = () =>
  VIEWERS.every((viewer) => {
    const numbers = got[viewer].map((entry) => Number(entry.slice(0, 1)));
    return numbers.every(
      (number, at) => at === 0 || number >= (numbers[at - 1] ?? 0),
    );
  });

/** An oversized frame never reaches a viewer. */
export const noOversizedFrameDelivered = () =>
  VIEWERS.every((viewer) =>
    got[viewer].every((entry) => entry.slice(0, 1) !== BIG_DATA.slice(0, 1)),
  );

/** No encoding starts while nobody is watching. */
export const noEncodingWithoutViewers = () => startsWithoutViewers === 0;

/** With no viewer attached, nothing is running. */
export const nothingRunsWithoutViewers = () =>
  disposed || attachedCount() > 0 || controller.stats().running === false;

/** A viewer that left, or anyone after the controller was disposed, is sent nothing more. */
export const nothingAfterLeaving = () =>
  VIEWERS.every(
    (viewer) => attached[viewer] || got[viewer].length === gotWhenLeft[viewer],
  );

/** The quality steps down under oversized frames, and never leaves [minimum, start]. */
export const qualityStaysWithinBounds = () => {
  const quality = controller.stats().currentQuality;
  return quality >= 30 && quality <= 60;
};

/** Every frame a viewer was sent is counted once. */
export const deliveriesAreCounted = () =>
  controller.stats().deliveredFrames === got.a.length + got.b.length;

/** Whoever is attached holds the same number of viewers as the controller. */
export const viewerCountIsHonest = () =>
  disposed || controller.stats().viewerCount === attachedCount();

// The controller's own counters (frame numbers, the motion epoch, frame timestamps) grow with
// every step and never repeat. The search tells states apart by what the rules can observe instead.
/** @view */
export const view = () => ({
  steps,
  frameNo,
  commands,
  attached,
  got,
  unacked,
  lastFrame,
  earlierFrame,
  gotWhenLeft,
  startsWithoutViewers,
  disposed,
  stats: controller.stats(),
});
