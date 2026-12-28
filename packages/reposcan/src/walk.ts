import { walkStep } from "@yuki/native";

// Wire values of native/core/reposcan.blood. A probe result resolves an
// already-counted directory entry. Every traversal owns its counters.
const inputs = {
  directoryRead: 0,
  ignored: 1,
  unreadable: 2,
  skip: 3,
  unknown: 4,
  directory: 5,
  file: 6,
  probedDirectory: 8,
  probedFile: 9,
} as const;
const actions = ["ignore", "descend", "emit", "stop", "probe", "read"] as const;

export class Walk {
  readonly #state: Uint32Array;
  constructor(
    purpose: "list" | "search" | "discover",
    limit: number,
    budget: number,
    depth = 0,
  ) {
    this.#state = new Uint32Array([
      limit,
      budget,
      depth,
      0,
      { list: 0, search: 1, discover: 2 }[purpose],
    ]);
  }
  next(kind: keyof typeof inputs, depth = 0): (typeof actions)[number] {
    const action = actions[walkStep(this.#state, inputs[kind], depth)];
    if (action === undefined) {
      throw new Error("Invalid Blood walk action");
    }
    return action;
  }
  get truncated(): boolean {
    return this.#state[3] === 1;
  }
}
