/**
 * In-memory response cache (LRU with per-entry TTL) and in-flight request coalescing.
 *
 * Caching is on by default (LEGISLATION_NZ_CACHE=off turns it off). It is held in this process
 * only: nothing is written to disk or shared with another process, and it is gone when the
 * process stops. In HTTP mode the one process, and so the one cache, serves every account the
 * operator admits. PCO replied by email on 17 December 2026 that it has no concerns with
 * caching responses. That reply was to a shorter-lived, opt-in proposal: the default and the
 * lifetimes are this project's own choices (docs/api-notes.md, issue #3). Entries are never
 * revalidated: they are
 * served for up to their lifetime, so a result can be that much older than the live API. Each
 * entry remembers when it was stored, so a result can say how old its oldest cached part is.
 *
 * Coalescing is always on: it shares one in-flight request between identical concurrent calls
 * and stores nothing once the request settles.
 */

let lastMark = 0;

/**
 * The next mark in this process's order of events: each is larger than every one before it.
 * "Was this stored before that call started?" is answered by comparing marks, never clock
 * times, so the answer holds when the system clock is set backwards. The clock is used only
 * for when an entry expires, for the time and age a result shows, and for comparing the ages
 * of version-list pages.
 */
export function nextMark(): number {
  lastMark += 1;
  return lastMark;
}

/** A cached value, when it was stored (ms since epoch), and its place in the order of events. */
export interface CachedValue {
  readonly value: unknown;
  readonly storedAt: number;
  readonly mark: number;
}

export interface ResponseCache {
  /**
   * The live entry for a key, or undefined if there is none or it has expired. With
   * `storedAfter`, an entry stored before that mark is not returned either (it stays until it
   * is replaced): Infinity therefore returns nothing.
   */
  read(key: string, storedAfter?: number): CachedValue | undefined;
  set(key: string, value: unknown, ttlMs: number): void;
  /** Forgets a key (used when a refresh finds its cached copy no longer holds). */
  delete(key: string): void;
}

interface Entry extends CachedValue {
  readonly expiresAt: number;
  readonly weight: number;
}

/** How long results are kept, in milliseconds, by tier. */
export interface CacheLifetimes {
  /**
   * "What is current": search results, a work's version list and a dated version's record.
   * These decide which version counts as the latest, and a record's status fields describe today.
   */
  readonly currentMs: number;
  /**
   * "Fixed text": provision text rendered from one dated version's XML. It is expected to change
   * only if PCO corrects that version in place.
   */
  readonly textMs: number;
}

/**
 * Default lifetimes in hours, and the one place they are defined (owner decision, 18 December
 * 2026: any one Act changes rarely, so results are kept for longer). LEGISLATION_NZ_CACHE_HOURS
 * and LEGISLATION_NZ_CACHE_TEXT_HOURS override them (src/config.ts). The API is a live view that
 * changes through the day as legislation is published, so a lifetime is also the longest a
 * result can lag it.
 */
export const DEFAULT_CACHE_HOURS = { current: 24, text: 168 } as const;

const HOUR_MS = 60 * 60 * 1000;

/** Lifetimes in milliseconds from lifetimes in hours. */
export function cacheLifetimes(
  hours: { readonly current: number; readonly text: number } = DEFAULT_CACHE_HOURS,
): CacheLifetimes {
  return { currentMs: hours.current * HOUR_MS, textMs: hours.text * HOUR_MS };
}

/**
 * Records each response used by one piece of work (a tool call, or one read of a version
 * list): when it was fetched (the time it arrived for one that came from the network, the time
 * it was stored for one that came from a cache) and its mark.
 *
 * `started` is the mark the work is judged from: the start of the tool call, including for a
 * read of a version list within it. A response with an earlier mark came from a
 * cache. One with a later mark was fetched for this work, even if a later step read it back
 * from the cache, so it is never counted as cached.
 */
export class FetchTracker {
  readonly #records: { readonly fetchedAt: number; readonly mark: number }[] = [];

  constructor(readonly started: number = nextMark()) {}

  record(fetchedAt: number, mark: number): void {
    this.#records.push({ fetchedAt, mark });
  }

  /** Adds everything another tracker recorded (judged against this tracker's own start). */
  absorb(other: FetchTracker): void {
    this.#records.push(...other.#records);
  }

  /** Fetch time of the oldest response that came from a cache, or undefined if none did. */
  get oldestCached(): number | undefined {
    const oldest = Math.min(
      ...this.#records.filter(({ mark }) => mark < this.started).map(({ fetchedAt }) => fetchedAt),
    );
    return oldest === Infinity ? undefined : oldest;
  }

  /** Milliseconds between the oldest and newest fetch times recorded (0 with fewer than two). */
  get spreadMs(): number {
    const times = this.#records.map(({ fetchedAt }) => fetchedAt);
    return Math.max(0, Math.max(...times) - Math.min(...times));
  }
}

/** An optional size budget: entries are weighed (for example in characters) and the total capped. */
export interface CacheBudget {
  readonly maxWeight: number;
  readonly weigh: (value: unknown) => number;
}

/**
 * Bounded LRU: a Map keeps insertion order, so re-inserting on read marks an entry as recent.
 * Bounded by entry count and, with a budget, by total weight; a value heavier than the whole
 * budget is not stored.
 */
export class MemoryCache implements ResponseCache {
  readonly #entries = new Map<string, Entry>();
  #weight = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly now: () => number = Date.now,
    private readonly budget?: CacheBudget,
  ) {}

  read(key: string, storedAfter?: number): CachedValue | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    this.#remove(key, entry);
    if (entry.expiresAt <= this.now()) return undefined;
    this.#add(key, entry);
    if (storedAfter !== undefined && entry.mark < storedAfter) return undefined;
    return { value: entry.value, storedAt: entry.storedAt, mark: entry.mark };
  }

  delete(key: string): void {
    const entry = this.#entries.get(key);
    if (entry !== undefined) this.#remove(key, entry);
  }

  set(key: string, value: unknown, ttlMs: number): void {
    // Weigh first: a weight that is not a finite, non-negative number would corrupt the running
    // total, so it is refused before anything changes (the key keeps any value it had).
    const weight = this.budget?.weigh(value) ?? 0;
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError(
        `Cache weight must be a finite, non-negative number, got ${String(weight)}.`,
      );
    }
    const previous = this.#entries.get(key);
    if (previous !== undefined) this.#remove(key, previous);
    if (this.budget !== undefined && weight > this.budget.maxWeight) return;
    const time = this.now();
    this.#add(key, { value, storedAt: time, mark: nextMark(), expiresAt: time + ttlMs, weight });
    const maxWeight = this.budget?.maxWeight ?? Infinity;
    // Over a limit: drop expired entries first, so they never push out live ones.
    if (this.#entries.size > this.maxEntries || this.#weight > maxWeight) {
      for (const [staleKey, stale] of this.#entries) {
        if (stale.expiresAt <= time) this.#remove(staleKey, stale);
      }
    }
    // Then evict least recently used entries (Map iterates oldest first; deleting while iterating is safe).
    for (const [oldest, entry] of this.#entries) {
      if (this.#entries.size <= this.maxEntries && this.#weight <= maxWeight) break;
      this.#remove(oldest, entry);
    }
  }

  get size(): number {
    return this.#entries.size;
  }

  /** Total weight held (0 without a budget). */
  get weight(): number {
    return this.#weight;
  }

  #add(key: string, entry: Entry): void {
    this.#entries.set(key, entry);
    this.#weight += entry.weight;
  }

  #remove(key: string, entry: Entry): void {
    this.#entries.delete(key);
    this.#weight -= entry.weight;
  }
}

/** Most API responses kept by the response cache. */
const RESPONSE_CACHE_MAX_ENTRIES = 500;
/**
 * Total size budget for the response cache, in characters of JSON. Parsed and frozen, a
 * response measured about 1.5 bytes per character (a real version list) and at most about 4.5
 * (the densest shape the schemas accept), so the cache holds at most about 36 MB. A 100-item
 * version list is about 55,000 characters, so about 145 of them fit.
 *
 * @internal Exported for tests.
 */
export const RESPONSE_CACHE_MAX_CHARS = 8_000_000;

/** The API response cache, bounded by entry count and by total size. */
export function createResponseCache(now: () => number = Date.now): MemoryCache {
  return new MemoryCache(RESPONSE_CACHE_MAX_ENTRIES, now, {
    maxWeight: RESPONSE_CACHE_MAX_CHARS,
    // Responses are parsed JSON, so their JSON length is a fair measure of their size.
    weigh: (value) => JSON.stringify(value).length,
  });
}

/** Shares a single in-flight promise per key between concurrent callers. */
export class Coalescer {
  readonly #inFlight = new Map<string, Promise<unknown>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.#inFlight.get(key);
    if (existing !== undefined) return existing as Promise<T>;
    const promise = task().finally(() => {
      this.#inFlight.delete(key);
    });
    this.#inFlight.set(key, promise);
    return promise;
  }

  get size(): number {
    return this.#inFlight.size;
  }
}
