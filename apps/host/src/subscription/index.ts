/*
 * The `subscription` target: what each machine's own clients say is left of their plans, kept here
 * so a page never asks a vendor on a repaint.
 *
 * Five native sources (`subscription-usage.ts` in `@yuki/client-contracts`): Antigravity, Cursor, Codex,
 * Claude Code and Mistral Vibe. Each is read on the machine that holds its sign-in — this host's own, or the remote
 * program's on an SSH host — so neither machine's credentials are ever used for the other, and a
 * reading of one machine is never served for another (the cache is keyed by both).
 *
 * Reading is bounded six ways:
 *
 * - A reading stands `SUBSCRIPTION_STANDS_MS`; an unforced refresh inside it answers from the cache
 *   without asking anything.
 * - No source on a machine is asked twice inside `SUBSCRIPTION_FLOOR_MS`, forced or not: the floor
 *   is what a person clicking refresh twice cannot cross.
 * - One ask at a time per source and machine: whoever asks while one is under way waits for that
 *   answer instead of starting a second (`native-usage`'s cost, times a vendor's page).
 * - A read is given `READ_TIMEOUT_MS`, and answered `timeout` past `TIMEOUT_GRACE_MS` whatever the
 *   reader does, so a hung CLI cannot hold the target forever.
 * - A failed ask keeps the pools of the last one, and says why it did not move (`SubscriptionReading`
 *   in the contract): a bar does not empty for a transient failure, and `sampledAt` says how old it
 *   is. A source that has nothing to read (`unavailable`) keeps nothing.
 * - Passive Magpie reads take up to `MAGPIE_CARDS_MS`. Only a selected card gets a longer
 *   vendor refresh. Failed reads keep the previous snapshot without extending its lifetime.
 */
import {
  isSubscriptionSource,
  SUBSCRIPTION_FLOOR_MS,
  SUBSCRIPTION_FAILURE_REASONS,
  SUBSCRIPTION_SOURCES,
  SUBSCRIPTION_STANDS_MS,
  type SubscriptionFailureReason,
  type SubscriptionMachine,
  type SubscriptionReading,
  type NativeSubscriptionSource,
  type SubscriptionSource,
} from "@yuki/client-contracts";
import type {
  AccountRead,
  MagpieCard,
  MagpieCards,
  MagpieUnread,
} from "@yuki/runtimes";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { op, publish, Refusal } from "@yuki/host-core/wire";
import { subscriptionPoolsOf, subscriptionReadingOf } from "./reading";

/** What one ask of a source is given, as oar's own readers bound themselves under it. */
export const READ_TIMEOUT_MS = 30_000;
/** The most grace past it: the ask is over whatever the reader is still doing. */
const TIMEOUT_GRACE_MS = 2000;
/** What a read of Magpie's saved cards is given: a sidebar's refresh, not a full source reading. */
const MAGPIE_CARDS_MS = 3000;

/** A failure a route names, so the reading says why without carrying any runtime's text. */
export class SourceFailure extends Error {
  readonly reason: SubscriptionFailureReason;

  constructor(reason: SubscriptionFailureReason) {
    super(reason);
    this.name = "SourceFailure";
    this.reason = reason;
  }
}

export interface SubscriptionProfileDescriptor {
  readonly id: string;
  readonly source: NativeSubscriptionSource;
  readonly label: string;
}

/** How the module reaches the machines: what it may show, and how one source of one is asked. */
export interface SubscriptionRoute {
  /** Every machine whose readings this host keeps, this one first. */
  machines: () => readonly string[];
  /** Active isolated account profiles on `machineId` whose runtime is a subscription source. */
  profiles?: (machineId: string) => readonly SubscriptionProfileDescriptor[];
  magpie?: {
    enabled: (id: string) => boolean;
    set: (id: string, on: boolean) => void;
    read: (
      id: string,
      on: boolean,
      refreshId?: string,
    ) => Promise<MagpieCards | MagpieUnread | null>;
  };
  /** One source of one machine, asked where its sign-in is. Throws `SourceFailure` to say why. */
  read: (
    machineId: string,
    source: NativeSubscriptionSource,
    timeoutMs: number,
    profileId?: string,
  ) => Promise<AccountRead>;
}

interface Kept {
  reading: SubscriptionReading;
  /** When the ask that produced it began (epoch ms): what the floor is counted from. */
  askedAt: number;
}

// Keep the gateway selector off the native reading sent to the client.
interface SavedReading {
  reading: SubscriptionReading;
  cardId: string | undefined;
}

// One shared Magpie snapshot per machine. A failed read keeps the last snapshot
// and can be retried without extending its lifetime.
interface MachineCards {
  cached?: {
    at: number;
    detected: boolean;
    accounts: SubscriptionReading[];
    readings: Partial<Record<NativeSubscriptionSource, SavedReading>>;
  };
  loading?: Promise<MagpieCards | MagpieUnread | null>;
  unread?: boolean;
  refreshed: Map<string, number>;
}

// Each source (including isolated profiles) owns its native request floor.
// Publish a saved card only for the source the caller actually refreshed.
interface SourceState {
  kept?: Kept;
  flight?: Promise<SubscriptionReading>;
  shown?: SavedReading;
  accountChangedAt?: number;
}

export class SubscriptionUsage {
  readonly #route: SubscriptionRoute;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #cards = new Map<string, MachineCards>();
  readonly #sources = new Map<string, SourceState>();

  constructor(
    route: SubscriptionRoute,
    options: {
      now?: (() => number) | undefined;
      timeoutMs?: number | undefined;
    } = {},
  ) {
    this.#route = route;
    this.#now = options.now ?? Date.now;
    this.#timeoutMs = options.timeoutMs ?? READ_TIMEOUT_MS;
  }

  #source(id: string): SourceState {
    let state = this.#sources.get(id);
    if (!state) {
      state = {};
      this.#sources.set(id, state);
    }
    return state;
  }

  /** What the cache holds, one entry per machine and per source; it asks nothing. */
  machines(): SubscriptionMachine[] {
    return this.#route
      .machines()
      .map((machineId) => this.#machineReading(machineId));
  }

  #profileReading(
    machineId: string,
    profile: SubscriptionProfileDescriptor,
  ): SubscriptionReading {
    const stored = this.#sources.get(key(machineId, profile.source, profile.id))
      ?.kept?.reading;
    const base = stored ?? idle(profile.source);
    return {
      ...base,
      profileId: profile.id,
      profileLabel: profile.label,
    };
  }

  #machineReading(machineId: string): SubscriptionMachine {
    const cards = this.#cards.get(machineId);
    const profiles = this.#route.profiles?.(machineId) ?? [];
    const profileReadings = profiles.map((profile) =>
      this.#profileReading(machineId, profile),
    );
    profileReadings.push(...(cards?.cached?.accounts ?? []));
    return {
      machineId,
      magpieDetected: cards?.cached?.detected ?? false,
      ...(cards?.unread === true ? { magpieUnread: true as const } : {}),
      useMagpie:
        cards?.cached?.detected === true &&
        this.#route.magpie?.enabled(machineId) === true,
      readings: SUBSCRIPTION_SOURCES.map((source) => {
        const state = this.#sources.get(key(machineId, source));
        return state?.shown?.reading ?? state?.kept?.reading ?? idle(source);
      }),
      ...(profileReadings.length > 0 ? { profileReadings } : {}),
    };
  }

  /**
   * Ask one machine's sources again — the one named, or all five (plus active isolated profiles).
   * `force` crosses the time a reading stands, and not the floor between two asks.
   */
  async refresh(args: {
    machineId: string;
    source?: SubscriptionSource | undefined;
    profileId?: string | undefined;
    force?: boolean | undefined;
  }): Promise<SubscriptionMachine> {
    const machineId = args.machineId;
    if (!this.#route.machines().includes(machineId)) {
      throw new Refusal("unknown_machine", "No such machine", { machineId });
    }
    if (args.source === "magpie") {
      const accounts = this.#cards.get(machineId)?.cached?.accounts;
      if (
        args.profileId === undefined ||
        accounts?.some((r) => r.profileId === args.profileId) !== true
      ) {
        throw new Refusal("unknown_source", "No such Magpie account");
      }
      await this.#loadCards(machineId, args.force === true, args.profileId);
      return this.#machineReading(machineId);
    }
    const profiles = this.#route.profiles?.(machineId) ?? [];
    if (args.profileId !== undefined) {
      const target = profiles.find((one) => one.id === args.profileId);
      if (
        target === undefined ||
        (args.source !== undefined && target.source !== args.source)
      ) {
        throw new Refusal("unknown_profile", "No such account profile", {
          machineId,
          profileId: args.profileId,
        });
      }
      // Isolated profiles never read from global Magpie cards.
      await this.#ask(machineId, target.source, args.force === true, target.id);
      return this.#machineReading(machineId);
    }
    const refreshId =
      args.source === undefined
        ? undefined
        : this.#sources.get(key(machineId, args.source))?.shown?.cardId;
    await this.#loadCards(machineId, args.force === true, refreshId);
    const sources =
      args.source === undefined ? SUBSCRIPTION_SOURCES : [args.source];
    const tasks: Promise<unknown>[] = sources.map((source) => {
      const card = this.#cards.get(machineId)?.cached?.readings[source];
      if (card) {
        this.#source(key(machineId, source)).shown = card;
        return Promise.resolve(card.reading);
      }
      return this.#ask(machineId, source, args.force === true);
    });
    if (args.source === undefined) {
      for (const profile of profiles) {
        tasks.push(
          this.#ask(machineId, profile.source, args.force === true, profile.id),
        );
      }
    }
    await Promise.all(tasks);
    return this.#machineReading(machineId);
  }

  // Keep saved cards separate so switching readers cannot bypass the native
  // request floor, transfer samples between accounts, or refresh credentials.
  async #loadCards(id: string, force: boolean, cardId?: string): Promise<void> {
    const magpie = this.#route.magpie;
    if (!magpie) {
      return;
    }
    const state: MachineCards = this.#cards.get(id) ?? { refreshed: new Map() };
    this.#cards.set(id, state);
    const refreshId = force ? cardId : undefined;
    // Join a passive read. A targeted refresh waits until it can re-check
    // the selected account and the per-card floor against the latest result.
    while (state.loading) {
      try {
        await state.loading;
      } catch {
        return;
      }
      if (refreshId === undefined || !state.cached) {
        return;
      }
    }
    const at = this.#now();
    const cached = state.cached;
    const enabled = magpie.enabled(id);
    if (refreshId !== undefined) {
      if (
        !enabled ||
        !cached ||
        (!cached.accounts.some((r) => r.profileId === refreshId) &&
          !Object.values(cached.readings).some((r) => r.cardId === refreshId))
      ) {
        return;
      }
      for (const [selector, when] of state.refreshed) {
        if (at - when >= SUBSCRIPTION_FLOOR_MS) {
          state.refreshed.delete(selector);
        }
      }
      if (state.refreshed.has(refreshId)) {
        return;
      }
      state.refreshed.set(refreshId, at);
    } else if (
      cached &&
      at - cached.at < (force ? SUBSCRIPTION_FLOOR_MS : SUBSCRIPTION_STANDS_MS)
    ) {
      return;
    }
    const pending = within(
      magpie.read(id, enabled, refreshId),
      refreshId === undefined ? MAGPIE_CARDS_MS : 35_000,
    );
    state.loading = pending;
    let answer: MagpieCards | MagpieUnread | null = null;
    try {
      answer = await pending;
      if (state.loading !== pending) {
        return;
      }
    } catch {
      // Offline machines didn't report unreadable cards.
      return;
    } finally {
      if (state.loading === pending) {
        delete state.loading;
      }
    }
    if (answer !== null && "unread" in answer) {
      state.unread = true;
      return;
    }
    delete state.unread;
    const cards = enabled ? answer : null;
    const readings: Partial<Record<NativeSubscriptionSource, SavedReading>> =
      {};
    for (const source of SUBSCRIPTION_SOURCES) {
      const card = cards?.[source];
      if (
        !card ||
        card.sampledAt <=
          (this.#sources.get(key(id, source))?.accountChangedAt ?? 0)
      ) {
        continue;
      }
      const reading = magpieReading(source, card, at);
      if (reading) {
        readings[source] = { reading, cardId: card.cardId };
      }
    }
    const accounts = (cards?.accounts ?? []).flatMap(
      (card) => magpieReading("magpie", card, at) ?? [],
    );
    state.cached = { at, detected: answer !== null, readings, accounts };
  }

  /** Publish the target and what it answers. Returns a teardown function. */
  register(wire: Wire): () => void {
    const offs: Array<() => void> = [
      publish(wire, "subscription", { list: () => this.machines() }),
      op(
        wire,
        "subscription",
        "setMagpie",
        async (args) => {
          const id = args.string("machineId");
          const enabled = args.optionalBoolean("enabled");
          const magpie = this.#route.magpie;
          if (
            !magpie ||
            enabled === undefined ||
            !this.#route.machines().includes(id) ||
            (enabled && this.#cards.get(id)?.cached?.detected !== true)
          ) {
            throw new Refusal("unavailable", "Magpie unavailable");
          }
          if (enabled !== magpie.enabled(id)) {
            magpie.set(id, enabled);
            this.#resetCards(id);
          }
          const result = await this.refresh({ machineId: id });
          wire.pushNow("subscription");
          return result;
        },
        { unordered: true },
      ),
      op(
        wire,
        "subscription",
        "refresh",
        async (args) => {
          const machineId = args.string("machineId");
          const wanted = args.optionalString("source");
          const profileId = args.optionalString("profileId");
          if (
            wanted !== undefined &&
            wanted !== "magpie" &&
            !isSubscriptionSource(wanted)
          ) {
            throw new Refusal("unknown_source", "No such subscription source", {
              source: wanted,
            });
          }
          const view = await this.refresh({
            machineId,
            ...(wanted === undefined ? {} : { source: wanted }),
            ...(profileId === undefined ? {} : { profileId }),
            force: args.optionalBoolean("force") ?? false,
          });
          wire.pushNow("subscription");
          return view;
        },
        { unordered: true },
      ),
    ];
    return () => {
      for (const off of offs) {
        off();
      }
    };
  }

  #resetCards(machineId: string): void {
    const cards = this.#cards.get(machineId);
    if (cards) {
      delete cards.loading;
      delete cards.cached;
    }
    for (const source of SUBSCRIPTION_SOURCES) {
      const state = this.#sources.get(key(machineId, source));
      if (state) {
        delete state.shown;
      }
    }
  }

  invalidate(
    machineId: string,
    source: NativeSubscriptionSource,
    profileId?: string,
  ): void {
    // Replace the state so an answer for a previous account cannot publish.
    this.#sources.delete(key(machineId, source, profileId));
    if (profileId !== undefined) {
      return;
    }
    const cards = this.#cards.get(machineId);
    if (cards) {
      delete cards.loading;
    }
    this.#forgetCard(machineId, source);
  }

  // A saved file can reappear after a failed read. Never restore a card
  // sampled before a known account change or a native sign-out.
  #forgetCard(machineId: string, source: NativeSubscriptionSource): void {
    const state = this.#source(key(machineId, source));
    state.accountChangedAt = this.#now();
    delete state.shown;
    const cached = this.#cards.get(machineId)?.cached;
    if (cached) {
      delete cached.readings[source];
    }
  }

  async #ask(
    machineId: string,
    source: NativeSubscriptionSource,
    force: boolean,
    profileId?: string,
  ): Promise<SubscriptionReading> {
    const id = key(machineId, source, profileId);
    const state = this.#source(id);
    const { flight, kept, shown: card } = state;
    if (flight !== undefined) {
      return flight;
    }
    const askedAt = this.#now();
    if (
      kept !== undefined &&
      askedAt - kept.askedAt <
        (force ? SUBSCRIPTION_FLOOR_MS : SUBSCRIPTION_STANDS_MS)
    ) {
      return kept.reading;
    }
    const run = this.#take(machineId, source, kept?.reading, profileId);
    state.flight = run;
    try {
      const reading = await run;
      if (this.#sources.get(id) !== state) {
        return reading;
      }
      state.kept = { reading, askedAt };
      if (
        profileId === undefined &&
        (reading.reason === "not_signed_in" ||
          reading.reason === "credentials_rejected" ||
          reading.reason === "credentials_expired")
      ) {
        this.#forgetCard(machineId, source);
      }
      // An expired/missing card falls back to native. Keep its original
      // sample on transient failure only, never in the native cache.
      if (card && state.shown === card) {
        if (reading.status === "error") {
          state.shown = {
            ...card,
            reading: {
              ...card.reading,
              status: "error",
              reason: reading.reason ?? "unknown",
              readAt: reading.readAt ?? askedAt,
            },
          };
        } else {
          delete state.shown;
        }
      }
      return reading;
    } finally {
      delete state.flight;
    }
  }

  async #take(
    machineId: string,
    source: NativeSubscriptionSource,
    previous: SubscriptionReading | undefined,
    profileId?: string,
  ): Promise<SubscriptionReading> {
    const annotate = (reading: SubscriptionReading): SubscriptionReading =>
      profileId === undefined ? reading : { ...reading, profileId };
    try {
      const read = await within(
        this.#route.read(machineId, source, this.#timeoutMs, profileId),
        this.#timeoutMs + graceOf(this.#timeoutMs),
      );
      const at = this.#now();
      if (read.kind === "failed") {
        return annotate(
          failed(
            source,
            read.reason,
            at,
            read.discardPrevious === true ? undefined : previous,
          ),
        );
      }
      const reading = subscriptionReadingOf(source, read, at);
      // An empty response from an available reader isn't a sign-out.
      if (
        read.kind === "snapshot" &&
        read.snapshot.kind === "available" &&
        reading.pools.length === 0
      ) {
        return annotate(failed(source, "unreadable", at, previous));
      }
      return annotate(reading);
    } catch (error) {
      return annotate(failed(source, reasonOf(error), this.#now(), previous));
    }
  }
}

function magpieReading(
  source: SubscriptionReading["source"],
  card: MagpieCard,
  at: number,
): SubscriptionReading | undefined {
  const pools = subscriptionPoolsOf(card.windows);
  if (pools.length === 0) {
    return undefined;
  }
  return {
    source,
    viaMagpie: true,
    status: "ok",
    readAt: at,
    sampledAt: card.sampledAt,
    pools,
    rateLimited: false,
    ...(source === "magpie" &&
      card.cardId !== undefined && { profileId: card.cardId }),
    ...(card.label !== undefined && { profileLabel: card.label }),
    ...(card.brandId !== undefined && { brandId: card.brandId }),
  };
}

/** A source this machine has not been asked about yet: no reading, and not a reading of 0. */
function idle(source: NativeSubscriptionSource): SubscriptionReading {
  return { source, status: "idle", pools: [], rateLimited: false };
}

/**
 * A failed ask: the last reading stands, with why it stopped moving. A source there is nothing to
 * read on keeps nothing, so a machine that signed out does not go on showing another's allowance.
 */
function failed(
  source: NativeSubscriptionSource,
  reason: SubscriptionFailureReason,
  at: number,
  previous: SubscriptionReading | undefined,
): SubscriptionReading {
  const kept = previous?.sampledAt !== undefined ? previous : undefined;
  return {
    source,
    status: "error",
    pools: kept?.pools ?? [],
    readAt: at,
    rateLimited: kept?.rateLimited ?? false,
    reason,
    ...(kept?.sampledAt === undefined ? {} : { sampledAt: kept.sampledAt }),
    ...(kept?.plan === undefined ? {} : { plan: kept.plan }),
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSubscriptionFailureReason(
  value: unknown,
): value is SubscriptionFailureReason {
  return (
    typeof value === "string" &&
    (SUBSCRIPTION_FAILURE_REASONS as readonly string[]).includes(value)
  );
}

/** Why an ask failed, from what the route threw; nothing of the error's own words is kept. */
function reasonOf(error: unknown): SubscriptionFailureReason {
  if (error instanceof SourceFailure) {
    return error.reason;
  }
  if (isObjectRecord(error)) {
    if (isSubscriptionFailureReason(error.reason)) {
      return error.reason;
    }
    // A machine the host has no runtime of that name for is not a failed read of a real one.
    if (
      isObjectRecord(error.problem) &&
      error.problem.code === "unknown_runtime"
    ) {
      return "unknown";
    }
  }
  return "provider_error";
}

/** How far past a read's time its answer may still arrive: a tenth of it, never more than the cap. */
function graceOf(timeoutMs: number): number {
  return Math.min(TIMEOUT_GRACE_MS, Math.max(1, timeoutMs / 10));
}

/** A promise that settles by `at` whatever the work behind it does, so an ask cannot hang. */
function within<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new SourceFailure("timeout"));
    }, timeoutMs);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function key(
  machineId: string,
  source: NativeSubscriptionSource,
  profileId?: string,
): string {
  return profileId === undefined
    ? `${machineId}\u0000${source}`
    : `${machineId}\u0000${source}\u0000${profileId}`;
}
