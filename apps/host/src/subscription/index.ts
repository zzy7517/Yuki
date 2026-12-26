/*
 * The `subscription` target: what each machine's own clients say is left of their plans, kept here
 * so a page never asks a vendor on a repaint.
 *
 * Five sources (`subscription-usage.ts` in `@yuki/client-contracts`): Antigravity, Cursor, Codex,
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
 * - Magpie's saved cards, asked the same way within `MAGPIE_CARDS_MS` — a sidebar's refresh waits
 *   seconds, not the half-minute a full source reading is given — and a reading of them that fails
 *   is not kept. What was read before stands where it is, and the next refresh asks again. When the
 *   machine says the cards are there and could not be read, that is said (`magpieUnread`); a machine
 *   that cannot be asked at all says nothing, for it was not asked.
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
  type SubscriptionSource,
} from "@yuki/client-contracts";
import type { AccountRead, MagpieCards, MagpieUnread } from "@yuki/runtimes";
import type { Wire } from "../pipe/wire-service";
import { op, publish, Refusal } from "../wire";
import { subscriptionReadingOf } from "./reading";

/** What one ask of a source is given, as oar's own readers bound themselves under it. */
export const READ_TIMEOUT_MS = 30_000;
/** The most grace past it: the ask is over whatever the reader is still doing. */
const TIMEOUT_GRACE_MS = 2_000;
/** What a read of Magpie's saved cards is given: a sidebar's refresh, not a full source reading. */
const MAGPIE_CARDS_MS = 3_000;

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
  readonly source: SubscriptionSource;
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
    ) => Promise<MagpieCards | MagpieUnread | null>;
  };
  /** One source of one machine, asked where its sign-in is. Throws `SourceFailure` to say why. */
  read: (
    machineId: string,
    source: SubscriptionSource,
    timeoutMs: number,
    profileId?: string,
  ) => Promise<AccountRead>;
}

interface Kept {
  reading: SubscriptionReading;
  /** When the ask that produced it began (epoch ms): what the floor is counted from. */
  askedAt: number;
}

export class SubscriptionUsage {
  readonly #route: SubscriptionRoute;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  readonly #cards = new Map<
    string,
    {
      at: number;
      detected: boolean;
      readings: Partial<Record<SubscriptionSource, SubscriptionReading>>;
    }
  >();
  // Reading the shared file for one source must not publish changes to the others.
  readonly #shownCards = new Map<string, SubscriptionReading>();
  readonly #accountChangedAt = new Map<string, number>();
  readonly #loading = new Map<
    string,
    Promise<{ answer: MagpieCards | MagpieUnread | null | undefined }>
  >();
  // Machines that said their saved cards are there and could not be read, the last time they
  // were asked (`magpieUnread`). A reading that failed is not kept in `#cards`, so the next
  // refresh asks again.
  readonly #unread = new Set<string>();
  readonly #kept = new Map<string, Kept>();
  readonly #flights = new Map<string, Promise<SubscriptionReading>>();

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

  /** What the cache holds, one entry per machine and per source; it asks nothing. */
  machines(): SubscriptionMachine[] {
    return this.#route.machines().map((machineId) => {
      const profiles = this.#route.profiles?.(machineId) ?? [];
      const profileReadings: SubscriptionReading[] = profiles.map((profile) => {
        const stored = this.#kept.get(
          key(machineId, profile.source, profile.id),
        )?.reading;
        const base = stored ?? idle(profile.source);
        return {
          ...base,
          profileId: profile.id,
          profileLabel: profile.label,
        };
      });
      return {
        machineId,
        magpieDetected: this.#cards.get(machineId)?.detected ?? false,
        ...(this.#unread.has(machineId) ? { magpieUnread: true as const } : {}),
        useMagpie: this.#route.magpie?.enabled(machineId) ?? false,
        readings: SUBSCRIPTION_SOURCES.map(
          (source) =>
            this.#shownCards.get(key(machineId, source)) ??
            this.#kept.get(key(machineId, source))?.reading ??
            idle(source),
        ),
        ...(profileReadings.length > 0 ? { profileReadings } : {}),
      };
    });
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
      await this.#ask(
        machineId,
        target.source,
        args.force === true,
        target.id,
        target.label,
      );
      const view = this.machines().find((one) => one.machineId === machineId);
      return view ?? { machineId, readings: [] };
    }
    await this.#loadCards(machineId, args.force === true);
    const sources =
      args.source === undefined ? SUBSCRIPTION_SOURCES : [args.source];
    const tasks: Promise<unknown>[] = sources.map((source) => {
      const card = this.#cards.get(machineId)?.readings[source];
      if (card) {
        this.#shownCards.set(key(machineId, source), card);
        return Promise.resolve(card);
      }
      return this.#ask(machineId, source, args.force === true);
    });
    if (args.source === undefined) {
      for (const profile of profiles) {
        tasks.push(
          this.#ask(
            machineId,
            profile.source,
            args.force === true,
            profile.id,
            profile.label,
          ),
        );
      }
    }
    await Promise.all(tasks);
    const view = this.machines().find((one) => one.machineId === machineId);
    return view ?? { machineId, readings: sources.map(idle) };
  }

  // Keep saved cards separate so switching readers cannot bypass the native
  // request floor, transfer samples between accounts, or refresh credentials.
  async #loadCards(id: string, force: boolean) {
    const magpie = this.#route.magpie;
    if (!magpie) return;
    const at = this.#now();
    const cached = this.#cards.get(id);
    if (
      cached &&
      at - cached.at < (force ? SUBSCRIPTION_FLOOR_MS : SUBSCRIPTION_STANDS_MS)
    )
      return;
    const enabled = magpie.enabled(id);
    const pending =
      this.#loading.get(id) ??
      within(magpie.read(id, enabled), MAGPIE_CARDS_MS).then(
        (answer) => ({ answer }),
        // The machine could not be asked (not connected, or it did not answer in time): that is
        // not its saying the cards could not be read.
        (): { answer: undefined } => ({ answer: undefined }),
      );
    this.#loading.set(id, pending);
    const { answer } = await pending;
    if (this.#loading.get(id) !== pending) return;
    this.#loading.delete(id);
    // Not read this time, either way: what was read before stands where it is, and nothing of
    // this is kept, so the next refresh asks again.
    if (answer === undefined) return;
    if (answer !== null && "unread" in answer) {
      this.#unread.add(id);
      return;
    }
    this.#unread.delete(id);
    const cards = answer;
    const readings: Partial<Record<SubscriptionSource, SubscriptionReading>> =
      {};
    for (const source of SUBSCRIPTION_SOURCES) {
      const card = cards?.[source];
      if (
        !enabled ||
        !card ||
        card.sampledAt <= (this.#accountChangedAt.get(key(id, source)) ?? 0)
      )
        continue;
      const reading = subscriptionReadingOf(
        source,
        {
          kind: "snapshot",
          snapshot: {
            kind: "available",
            windows: card.windows,
            rateLimited: false,
          },
        },
        at,
      );
      if (reading.status === "ok")
        readings[source] = {
          ...reading,
          sampledAt: card.sampledAt,
          viaMagpie: true,
        };
    }
    this.#cards.set(id, { at, detected: cards !== null, readings });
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
            (enabled && !this.#cards.get(id)?.detected)
          )
            throw new Refusal("unavailable", "Magpie unavailable");
          if (enabled !== magpie.enabled(id)) {
            magpie.set(id, enabled);
            this.#loading.delete(id);
            this.#cards.delete(id);
            for (const source of SUBSCRIPTION_SOURCES) {
              this.#shownCards.delete(key(id, source));
            }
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
          if (wanted !== undefined && !isSubscriptionSource(wanted)) {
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
      for (const off of offs) off();
    };
  }

  invalidate(
    machineId: string,
    source: SubscriptionSource,
    profileId?: string,
  ) {
    const id = key(machineId, source, profileId);
    if (profileId === undefined) {
      this.#loading.delete(machineId);
      this.#forgetCard(machineId, source);
    }
    this.#kept.delete(id);
    this.#flights.delete(id);
  }

  // A saved file can reappear after a failed read. Never restore a card
  // sampled before a known account change or a native sign-out.
  #forgetCard(machineId: string, source: SubscriptionSource): void {
    const id = key(machineId, source);
    this.#accountChangedAt.set(id, this.#now());
    const cards = this.#cards.get(machineId);
    if (cards) {
      delete cards.readings[source];
    }
    this.#shownCards.delete(id);
  }

  async #ask(
    machineId: string,
    source: SubscriptionSource,
    force: boolean,
    profileId?: string,
    profileLabel?: string,
  ): Promise<SubscriptionReading> {
    const id = key(machineId, source, profileId);
    const flight = this.#flights.get(id);
    if (flight !== undefined) return await flight;
    const askedAt = this.#now();
    const kept = this.#kept.get(id);
    if (
      kept !== undefined &&
      askedAt - kept.askedAt <
        (force ? SUBSCRIPTION_FLOOR_MS : SUBSCRIPTION_STANDS_MS)
    ) {
      return kept.reading;
    }
    const card = profileId === undefined ? this.#shownCards.get(id) : undefined;
    const run = this.#take(
      machineId,
      source,
      kept?.reading,
      profileId,
      profileLabel,
    );
    this.#flights.set(id, run);
    try {
      const reading = await run;
      if (this.#flights.get(id) === run) {
        this.#kept.set(id, { reading, askedAt });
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
        if (card && this.#shownCards.get(id) === card) {
          if (reading.status === "error") {
            this.#shownCards.set(id, {
              ...card,
              status: "error",
              reason: reading.reason ?? "unknown",
              readAt: reading.readAt ?? askedAt,
            });
          } else {
            this.#shownCards.delete(id);
          }
        }
      }
      return reading;
    } finally {
      if (this.#flights.get(id) === run) this.#flights.delete(id);
    }
  }

  async #take(
    machineId: string,
    source: SubscriptionSource,
    previous: SubscriptionReading | undefined,
    profileId?: string,
    profileLabel?: string,
  ): Promise<SubscriptionReading> {
    const annotate = (reading: SubscriptionReading): SubscriptionReading =>
      profileId === undefined
        ? reading
        : {
            ...reading,
            profileId,
            ...(profileLabel === undefined ? {} : { profileLabel }),
          };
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
            read.discardPrevious ? undefined : previous,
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

/** A source this machine has not been asked about yet: no reading, and not a reading of 0. */
function idle(source: SubscriptionSource): SubscriptionReading {
  return { source, status: "idle", pools: [], rateLimited: false };
}

/**
 * A failed ask: the last reading stands, with why it stopped moving. A source there is nothing to
 * read on keeps nothing, so a machine that signed out does not go on showing another's allowance.
 */
function failed(
  source: SubscriptionSource,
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
  if (error instanceof SourceFailure) return error.reason;
  if (isObjectRecord(error)) {
    if (isSubscriptionFailureReason(error.reason)) return error.reason;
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
    const timer = setTimeout(
      () => reject(new SourceFailure("timeout")),
      timeoutMs,
    );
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
  source: SubscriptionSource,
  profileId?: string,
): string {
  return profileId === undefined
    ? `${machineId}\u0000${source}`
    : `${machineId}\u0000${source}\u0000${profileId}`;
}
