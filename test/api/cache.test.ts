import { describe, expect, it } from "vitest";
import {
  cacheLifetimes,
  Coalescer,
  createResponseCache,
  DEFAULT_CACHE_HOURS,
  FetchTracker,
  MemoryCache,
  nextMark,
  RESPONSE_CACHE_MAX_CHARS,
} from "../../src/api/cache.js";

describe("MemoryCache", () => {
  it("expires entries after their TTL", () => {
    let now = 0;
    const cache = new MemoryCache(10, () => now);
    cache.set("a", 1, 100);
    expect(cache.read("a")?.value).toBe(1);
    now = 100;
    expect(cache.read("a")?.value).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  it("evicts the least recently used entry when full", () => {
    const cache = new MemoryCache(2);
    cache.set("a", 1, 1000);
    cache.set("b", 2, 1000);
    expect(cache.read("a")?.value).toBe(1); // a is now most recent
    cache.set("c", 3, 1000);
    expect(cache.read("b")?.value).toBeUndefined();
    expect(cache.read("a")?.value).toBe(1);
    expect(cache.read("c")?.value).toBe(3);
    expect(cache.size).toBe(2);
  });

  it("replaces an existing key", () => {
    const cache = new MemoryCache(2);
    cache.set("a", 1, 1000);
    cache.set("a", 2, 1000);
    expect(cache.read("a")?.value).toBe(2);
    expect(cache.size).toBe(1);
  });

  it("remembers when each entry was stored, and a read does not change it", () => {
    let now = 500;
    const cache = new MemoryCache(10, () => now);
    cache.set("a", "first", 10_000);
    now = 700;
    cache.set("b", "second", 10_000);
    now = 900;
    expect(cache.read("a")).toMatchObject({ value: "first", storedAt: 500 });
    expect(cache.read("b")).toMatchObject({ value: "second", storedAt: 700 });
    expect(cache.read("a")).toMatchObject({ value: "first", storedAt: 500 });
    // Storing again restarts both the stored time and the lifetime.
    cache.set("a", "again", 10_000);
    expect(cache.read("a")).toMatchObject({ value: "again", storedAt: 900 });
    now = 10_700;
    expect(cache.read("b")).toBeUndefined();
    expect(cache.read("a")).toMatchObject({ value: "again", storedAt: 900 });
    expect(cache.read("missing")).toBeUndefined();
  });

  it("gives each entry a mark later than every mark before it, whatever the clock says", () => {
    let now = 5000;
    const cache = new MemoryCache(10, () => now);
    const before = nextMark();
    cache.set("a", 1, 10_000);
    // The clock is set back before the next entry is stored.
    now = 1000;
    cache.set("b", 2, 10_000);
    const after = nextMark();
    const [a, b] = [cache.read("a"), cache.read("b")];
    expect([a?.storedAt, b?.storedAt]).toEqual([5000, 1000]);
    expect(before).toBeLessThan(a?.mark ?? NaN);
    expect(a?.mark).toBeLessThan(b?.mark ?? NaN);
    expect(b?.mark).toBeLessThan(after);
    // A read does not change the mark; storing again gives a new, later one.
    expect(cache.read("a")?.mark).toBe(a?.mark);
    cache.set("a", 3, 10_000);
    expect(cache.read("a")?.mark).toBeGreaterThan(after);
  });

  it("can be asked for nothing stored before a mark, and keeps what it does not return", () => {
    let now = 1000;
    const cache = new MemoryCache(10, () => now);
    const before = nextMark();
    cache.set("a", "kept", 10_000);
    const after = nextMark();
    const stored = cache.read("a")?.mark ?? NaN;
    now = 3000;
    expect(cache.read("a", before)).toMatchObject({ value: "kept", storedAt: 1000 });
    // The entry's own mark is not before itself.
    expect(cache.read("a", stored)).toMatchObject({ value: "kept", mark: stored });
    expect(cache.read("a", after)).toBeUndefined();
    expect(cache.read("a", Infinity)).toBeUndefined();
    // Stored too early for that reader, but still there for one that does not mind.
    expect(cache.read("a")).toMatchObject({ value: "kept", storedAt: 1000 });
    expect(cache.size).toBe(1);
    // The clock plays no part: set back, the entry is still older than the later mark.
    now = 0;
    expect(cache.read("a", after)).toBeUndefined();
    expect(cache.read("a", before)).toMatchObject({ value: "kept" });
    // An expired entry is not returned whatever is asked.
    now = 11_000;
    expect(cache.read("a", before)).toBeUndefined();
  });

  it("forgets a deleted key, releasing its weight", () => {
    const cache = new MemoryCache(10, Date.now, {
      maxWeight: 100,
      weigh: (value) => String(value).length,
    });
    cache.set("a", "aaaa", 1000);
    cache.set("b", "bb", 1000);
    cache.delete("a");
    cache.delete("never stored");
    expect(cache.read("a")?.value).toBeUndefined();
    expect([cache.size, cache.weight]).toEqual([1, 2]);
  });
});

describe("cache lifetimes", () => {
  it("default to 24 hours for what is current and 7 days for fixed text", () => {
    expect(DEFAULT_CACHE_HOURS).toEqual({ current: 24, text: 168 });
    expect(cacheLifetimes()).toEqual({
      currentMs: 24 * 60 * 60 * 1000,
      textMs: 7 * 24 * 60 * 60 * 1000,
    });
  });

  it("convert configured hours, including part hours", () => {
    expect(cacheLifetimes({ current: 0.25, text: 2 })).toEqual({
      currentMs: 15 * 60 * 1000,
      textMs: 2 * 60 * 60 * 1000,
    });
  });
});

describe("FetchTracker", () => {
  it("reports nothing cached, and no spread, when empty or holding one live read", () => {
    const tracker = new FetchTracker();
    expect([tracker.oldestCached, tracker.spreadMs]).toEqual([undefined, 0]);
    tracker.record(6000, nextMark());
    expect([tracker.oldestCached, tracker.spreadMs]).toEqual([undefined, 0]);
  });

  it("starts at the next mark, or at a mark it is given", () => {
    const before = nextMark();
    const tracker = new FetchTracker();
    expect(tracker.started).toBe(before + 1);
    expect(nextMark()).toBe(before + 2);
    expect(new FetchTracker(before).started).toBe(before);
  });

  it("counts as cached only what was stored before it started, whatever the clock says", () => {
    const early = [nextMark(), nextMark(), nextMark()] as const;
    const tracker = new FetchTracker();
    // Fetched after the start: fetched for this work, however it was read back. The second
    // has an earlier clock time than the first (the clock was set back), which changes nothing.
    tracker.record(9000, nextMark());
    tracker.record(5000, nextMark());
    expect([tracker.oldestCached, tracker.spreadMs]).toEqual([undefined, 4000]);
    // Stored before the start: these came from a cache, and the oldest fetch time is
    // reported, even one that the clock puts after the live reads.
    tracker.record(9500, early[2]);
    expect([tracker.oldestCached, tracker.spreadMs]).toEqual([9500, 4500]);
    tracker.record(2000, early[0]);
    tracker.record(3000, early[1]);
    expect([tracker.oldestCached, tracker.spreadMs]).toEqual([2000, 7500]);
  });

  it("absorbs another tracker's records, judging them by its own start", () => {
    const call = new FetchTracker();
    const between = nextMark();
    const later = new FetchTracker();
    // One read of a list used a page stored at `between` and one fetched after both starts.
    const scan = new FetchTracker();
    scan.record(7000, between);
    scan.record(8500, nextMark());
    expect(scan.oldestCached).toBe(7000);

    // For the call that started before that page was stored, it was fetched during the call.
    call.absorb(scan);
    expect([call.oldestCached, call.spreadMs]).toEqual([undefined, 1500]);

    // For the one that started after, it is a cached page, and older than its own cached read.
    later.record(7400, between);
    later.absorb(scan);
    expect([later.oldestCached, later.spreadMs]).toEqual([7000, 1500]);
    later.absorb(new FetchTracker());
    expect([later.oldestCached, later.spreadMs]).toEqual([7000, 1500]);
  });
});

describe("MemoryCache with a size budget", () => {
  const budget = { maxWeight: 100, weigh: (value: unknown) => String(value).length };

  it("never holds more than its budget, evicting least recently used entries", () => {
    const cache = new MemoryCache(1000, Date.now, budget);
    for (let i = 0; i < 50; i += 1) {
      cache.set(`k${String(i)}`, "x".repeat(30 + (i % 7)), 1000);
      expect(cache.weight).toBeLessThanOrEqual(100);
    }
    expect(cache.size).toBeLessThanOrEqual(3);
    expect(cache.read("k49")?.value).toBe("x".repeat(30));
    expect(cache.read("k0")?.value).toBeUndefined();
  });

  it("keeps a recently read entry over an older one", () => {
    const cache = new MemoryCache(1000, Date.now, budget);
    cache.set("a", "a".repeat(40), 1000);
    cache.set("b", "b".repeat(40), 1000);
    cache.read("a");
    cache.set("c", "c".repeat(40), 1000);
    expect(cache.read("b")?.value).toBeUndefined();
    expect(cache.read("a")?.value).toBe("a".repeat(40));
    expect(cache.weight).toBe(80);
  });

  it("does not store a value heavier than the whole budget, and drops the old value for its key", () => {
    const cache = new MemoryCache(1000, Date.now, budget);
    cache.set("a", "small", 1000);
    cache.set("a", "y".repeat(101), 1000);
    expect(cache.read("a")?.value).toBeUndefined();
    expect([cache.size, cache.weight]).toEqual([0, 0]);
  });

  it("releases the weight of replaced and expired entries", () => {
    let now = 0;
    const cache = new MemoryCache(1000, () => now, budget);
    cache.set("a", "x".repeat(60), 10);
    cache.set("a", "x".repeat(20), 10);
    expect(cache.weight).toBe(20);
    now = 10;
    expect(cache.read("a")?.value).toBeUndefined();
    expect(cache.weight).toBe(0);
  });

  it("keeps a value weighing exactly the budget, and totals landing exactly on it", () => {
    const exact = new MemoryCache(1000, Date.now, budget);
    exact.set("a", "a".repeat(30), 1000);
    exact.set("b", "b".repeat(100), 1000);
    expect([exact.read("a")?.value, exact.read("b")?.value, exact.weight]).toEqual([
      undefined,
      "b".repeat(100),
      100,
    ]);
    const halves = new MemoryCache(1000, Date.now, budget);
    halves.set("a", "a".repeat(50), 1000);
    halves.set("b", "b".repeat(50), 1000);
    expect([halves.size, halves.weight]).toEqual([2, 100]);
  });

  it("drops expired entries before evicting live ones", () => {
    let now = 0;
    const cache = new MemoryCache(1000, () => now, budget);
    cache.set("old", "o".repeat(40), 5);
    cache.set("live", "l".repeat(40), 1000);
    cache.read("old"); // most recently used, but about to expire
    now = 10;
    cache.set("new", "n".repeat(40), 1000);
    expect(cache.read("live")?.value).toBe("l".repeat(40));
    expect(cache.read("new")?.value).toBe("n".repeat(40));
    expect(cache.weight).toBe(80);
  });

  it("keeps a key's existing value when a new value's weight is refused", () => {
    let bad = false;
    const cache = new MemoryCache(10, Date.now, {
      maxWeight: 100,
      weigh: (value) => (bad ? Number.NaN : String(value).length),
    });
    cache.set("a", "good", 1000);
    bad = true;
    expect(() => {
      cache.set("a", "worse", 1000);
    }).toThrow(RangeError);
    expect([cache.read("a")?.value, cache.weight]).toEqual(["good", 4]);
  });

  it.each([Number.NaN, -1, Infinity])("refuses a weight of %s", (weight) => {
    const cache = new MemoryCache(10, Date.now, { maxWeight: 100, weigh: () => weight });
    expect(() => {
      cache.set("a", "x", 1000);
    }).toThrow(RangeError);
    expect([cache.size, cache.weight]).toEqual([0, 0]);
  });

  it("weighs nothing without a budget", () => {
    const cache = new MemoryCache(2);
    cache.set("a", "x".repeat(1000), 1000);
    expect(cache.weight).toBe(0);
  });
});

describe("the response cache", () => {
  it("stays within its size budget, weighing responses by their JSON length", () => {
    let now = 0;
    const cache = createResponseCache(() => now);
    // Each response is about a tenth of the budget, so about ten fit.
    const response = (i: number) => ({ id: i, text: "x".repeat(RESPONSE_CACHE_MAX_CHARS / 10) });
    for (let i = 0; i < 25; i += 1) {
      cache.set(String(i), response(i), 1000);
      expect(cache.weight).toBeLessThanOrEqual(RESPONSE_CACHE_MAX_CHARS);
    }
    expect(cache.size).toBe(9);
    expect(cache.read("24")?.value).toEqual(response(24));
    expect(cache.read("0")?.value).toBeUndefined();
    now += 1001;
    expect(cache.read("24")?.value).toBeUndefined();
  });

  it("keeps at most 500 responses", () => {
    const cache = createResponseCache();
    for (let i = 0; i <= 500; i += 1) cache.set(String(i), { i }, 60_000);
    expect(cache.size).toBe(500);
    expect(cache.read("0")?.value).toBeUndefined();
    expect(cache.read("500")?.value).toEqual({ i: 500 });
  });

  it("uses the real clock by default", () => {
    const cache = createResponseCache();
    cache.set("a", { ok: true }, 60_000);
    expect(cache.read("a")?.value).toEqual({ ok: true });
    expect(cache.weight).toBe(JSON.stringify({ ok: true }).length);
  });
});

describe("Coalescer", () => {
  it("shares in-flight work and clears it afterwards, including on failure", async () => {
    const co = new Coalescer();
    let runs = 0;
    const task = () => {
      runs += 1;
      return Promise.resolve(runs);
    };
    const [a, b] = await Promise.all([co.run("k", task), co.run("k", task)]);
    expect([a, b, runs, co.size]).toEqual([1, 1, 1, 0]);
    await expect(co.run("k", () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(co.size).toBe(0);
  });
});
