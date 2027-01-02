import type { AttachmentReadChunkResult } from "@yuki/client-contracts";
import { effect, mount, platform, signal } from "nsh";
import { expect, test } from "nsh/test";
import { createHost, Host, type HostAddress } from "../src/services/host";
import {
  forgetPicture,
  rememberPicture,
  useAttachmentPictures,
} from "../src/services/pictures";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  const box: {
    resolve?: (value: T) => void;
    reject?: (reason?: unknown) => void;
  } = {};
  const promise = new Promise<T>((resolve, reject) => {
    box.resolve = resolve;
    box.reject = reject;
  });
  return {
    promise,
    resolve: (value: T): void => {
      box.resolve?.(value);
    },
    reject: (reason?: unknown): void => {
      box.reject?.(reason);
    },
  };
}

async function flush(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function makeRelayAddress(relayHostId: string): HostAddress {
  return {
    origin: `https://${relayHostId}.relay.yuki.invalid`,
    relay: {
      url: "wss://relay.invalid",
      relayHostId,
      relayEpoch: 1,
      hostName: "test-host",
      hostX25519PubB64: "AAAA",
      hostEd25519PubB64: "BBBB",
      directOrigins: [],
      deviceId: "dev-1",
      deviceEd25519PubB64: "CCCC",
      deviceEd25519PrivatePkcs8B64: "DDDD",
      resumeBundle: {},
      mode: "relay-only",
    },
  };
}

interface BlobSpy {
  created: string[];
  revoked: string[];
  restore: () => void;
}

function stubWebBlobUrls(): BlobSpy {
  const prevOs = platform.os;
  const prevCreate: unknown = Reflect.get(URL, "createObjectURL");
  const prevRevoke: unknown = Reflect.get(URL, "revokeObjectURL");
  const created: string[] = [];
  const revoked: string[] = [];
  let seq = 0;

  Reflect.set(platform, "os", "web");
  Reflect.set(URL, "createObjectURL", (): string => {
    const url = `blob:test-picture-${++seq}`;
    created.push(url);
    return url;
  });
  Reflect.set(URL, "revokeObjectURL", (url: string): void => {
    revoked.push(url);
  });

  return {
    created,
    revoked,
    restore: (): void => {
      Reflect.set(platform, "os", prevOs);
      Reflect.set(URL, "createObjectURL", prevCreate);
      Reflect.set(URL, "revokeObjectURL", prevRevoke);
    },
  };
}

function mountPictureHost(
  address: HostAddress,
  onReadChunk: (attachmentId: string) => Promise<AttachmentReadChunkResult>,
): {
  pictureOf: ReturnType<typeof useAttachmentPictures>;
  dispose: () => void;
} {
  const host = createHost();
  host.address.set(address);
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: ["attachments.readChunk"],
  }));
  Reflect.set(
    host,
    "call",
    async (
      target: string,
      action: string,
      args?: { attachmentId?: string },
    ): Promise<unknown> => {
      if (target === "attachments" && action === "readChunk") {
        return onReadChunk(args?.attachmentId ?? "");
      }
      throw new Error(`unexpected call ${target}.${action}`);
    },
  );

  const ref: { pictureOf?: ReturnType<typeof useAttachmentPictures> } = {};
  const dispose = mount(() => {
    function Capture(): null {
      ref.pictureOf = useAttachmentPictures();
      return null;
    }
    return (
      <Host.Provider value={host}>
        <Capture />
      </Host.Provider>
    );
  });
  if (ref.pictureOf === undefined) {
    throw new Error("pictureOf was not initialized");
  }
  return { pictureOf: ref.pictureOf, dispose };
}

test("picture cache bounds capacity via LRU and revokes evicted blob URLs", () => {
  const spy = stubWebBlobUrls();
  const address = makeRelayAddress("lru-host");
  const origin = "relay:lru-host";
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const total = 140;
  const { pictureOf, dispose } = mountPictureHost(address, async () => {
    throw new Error("should not fetch remembered pictures");
  });

  try {
    for (let i = 0; i < 128; i++) {
      rememberPicture(origin, `pic-${i}`, bytes, "image/png");
    }
    const url0 = pictureOf({ id: "pic-0", name: "0.png", size: 4 }).src();
    const url1 = spy.created[1];
    expect(url0).toBe(spy.created[0]);
    expect(url1).toBeDefined();

    // Touch pic-0 above so it stays hot while inserting 12 more pictures evicts pic-1..pic-12.
    for (let i = 128; i < total; i++) {
      rememberPicture(origin, `pic-${i}`, bytes, "image/png");
    }

    expect(spy.revoked.length).toBeGreaterThanOrEqual(12);
    expect(spy.revoked).toContain(url1);
    expect(spy.revoked).not.toContain(url0);
    expect(pictureOf({ id: "pic-0", name: "0.png", size: 4 }).src()).toBe(url0);
    expect(
      pictureOf({ id: "pic-1", name: "1.png", size: 4 }).src(),
    ).toBeUndefined();
  } finally {
    dispose();
    for (let i = 0; i < total; i++) {
      forgetPicture(origin, `pic-${i}`);
    }
    spy.restore();
  }
});

test("forgetPicture does not subscribe reactive callers and ignores stale rejected loads", async () => {
  const spy = stubWebBlobUrls();
  const address = makeRelayAddress("forget-host");
  const origin = "relay:forget-host";
  const chunkGate = deferred<AttachmentReadChunkResult>();
  const { pictureOf, dispose } = mountPictureHost(
    address,
    async () => chunkGate.promise,
  );
  const failedObserved: boolean[] = [];
  const forgetTrigger = signal(0);
  let forgetEffectRuns = 0;

  const disposeEffects = mount(() => {
    const pic = pictureOf({ id: "race-forget", name: "a.png", size: 4 });
    effect(() => {
      failedObserved.push(pic.failed());
    });
    effect(() => {
      const count = forgetTrigger();
      forgetEffectRuns++;
      if (count > 0) {
        forgetPicture(origin, "race-forget");
      }
    });
    pic.load();
    return null;
  });

  try {
    expect(failedObserved).toEqual([false]);
    expect(forgetEffectRuns).toBe(1);

    forgetTrigger.set(1);
    expect(forgetEffectRuns).toBe(2);

    chunkGate.reject(new Error("network down"));
    await flush();

    // Neither the reactive forgetPicture caller nor the detached observer should react
    // to a rejection for an entry that was already forgotten.
    expect(forgetEffectRuns).toBe(2);
    expect(failedObserved).toEqual([false]);
  } finally {
    disposeEffects();
    dispose();
    forgetPicture(origin, "race-forget");
    spy.restore();
  }
});

test("rememberPicture notifies existing subscribers and supersedes an in-flight load without leaking its blob URL", async () => {
  const spy = stubWebBlobUrls();
  const address = makeRelayAddress("remember-host");
  const origin = "relay:remember-host";
  const chunkGate = deferred<AttachmentReadChunkResult>();
  const { pictureOf, dispose } = mountPictureHost(
    address,
    async () => chunkGate.promise,
  );
  const observedSrcs: (string | undefined)[] = [];

  const disposeEffects = mount(() => {
    const pic = pictureOf({ id: "race-remember", name: "b.png", size: 3 });
    effect(() => {
      observedSrcs.push(pic.src());
    });
    pic.load();
    return null;
  });

  try {
    expect(observedSrcs).toEqual([undefined]);

    rememberPicture(
      origin,
      "race-remember",
      new Uint8Array([9, 8, 7]),
      "image/png",
    );
    const rememberedUrl = spy.created[0];
    expect(rememberedUrl).toBeDefined();
    expect(observedSrcs.at(-1)).toBe(rememberedUrl);

    // Late in-flight load completes after rememberPicture already populated the entry.
    chunkGate.resolve({
      id: "race-remember",
      name: "b.png",
      contentType: "image/png",
      size: 3,
      offset: 0,
      data: btoa("abc"),
      done: true,
    });
    await flush();

    const lateUrl = spy.created[1];
    expect(lateUrl).toBeDefined();
    expect(observedSrcs.at(-1)).toBe(rememberedUrl);
    expect(spy.revoked).toContain(lateUrl);
    expect(spy.revoked).not.toContain(rememberedUrl);
  } finally {
    disposeEffects();
    dispose();
    forgetPicture(origin, "race-remember");
    spy.restore();
  }
});
