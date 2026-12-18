import { describe, expect, it } from "vitest";
import {
  cacheLifetimes,
  Coalescer,
  createResponseCache,
  DEFAULT_CACHE_HOURS,
  FetchTracker,
  MemoryCache,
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
    expect(cache.read("a")).toEqual({ value: "first", storedAt: 500 });
    expect(cache.read("b")).toEqual({ value: "second", storedAt: 700 });
    expect(cache.read("a")).toEqual({ value: "first", storedAt: 500 });
    // Storing again restarts both the stored time and the lifetime.
    cache.set("a", "again", 10_000);
    expect(cache.read("a")).toEqual({ value: "again", storedAt: 900 });
    now = 10_700;
    expect(cache.read("b")).toBeUndefined();
    expect(cache.read("a")).toEqual({ value: "again", storedAt: 900 });
    expect(cache.read("missing")).toBeUndefined();
  });

  it("can be asked for nothing older than a given time, and keeps what it does not return", () => {
    let now = 1000;
    const cache = new MemoryCache(10, () => now);
    cache.set("a", "kept", 10_000);
    now = 3000;
    expect(cache.read("a", 1000)).toEqual({ value: "kept", storedAt: 1000 });
    expect(cache.read("a", 999)).toEqual({ value: "kept", storedAt: 1000 });
    expect(cache.read("a", 1001)).toBeUndefined();
    expect(cache.read("a", Infinity)).toBeUndefined();
    // Too old for that reader, but still there for one that does not mind.
    expect(cache.read("a")).toEqual({ value: "kept", storedAt: 1000 });
    expect(cache.size).toBe(1);
    // An expired entry is not returned whatever is asked.
    now = 11_000;
    expect(cache.read("a", 0)).toBeUndefined();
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
    const tracker = new FetchTracker(5000);
    expect([tracker.startedAt, tracker.oldestCached, tracker.spreadMs]).toEqual([
      5000,
      undefined,
      0,
    ]);
    tracker.record(6000);
    expect([tracker.oldestCached, tracker.spreadMs]).toEqual([undefined, 0]);
  });

  it("counts as cached only what was fetched before it started", () => {
    const tracker = new FetchTracker(5000);
    // Fetched at the very start, or later: fetched for this work, however it was read back.
    tracker.record(5000);
    tracker.record(9000);
    expect([tracker.oldestCached, tracker.spreadMs]).toEqual([undefined, 4000]);
    // Fetched before the start: these came from a cache, and the oldest is reported.
    tracker.record(4999);
    expect(tracker.oldestCached).toBe(4999);
    tracker.record(2000);
    tracker.record(3000);
    expect([tracker.oldestCached, tracker.spreadMs]).toEqual([2000, 7000]);
  });

  it("absorbs another tracker's records, judging them by its own start", () => {
    // One scan of a list, started at 8000, used a page cached at 7000 and one fetched at 8500.
    const scan = new FetchTracker(8000);
    scan.record(7000);
    scan.record(8500);
    expect(scan.oldestCached).toBe(7000);

    // For a tool call that started at 6000, the page from 7000 was fetched during the call.
    const call = new FetchTracker(6000);
    call.absorb(scan);
    expect([call.oldestCached, call.spreadMs]).toEqual([undefined, 1500]);

    // For one that started at 7500 it is a cached page, and older than the call's own read.
    const later = new FetchTracker(7500);
    later.record(7400);
    later.absorb(scan);
    expect([later.oldestCached, later.spreadMs]).toEqual([7000, 1500]);
    later.absorb(new FetchTracker(0));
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
