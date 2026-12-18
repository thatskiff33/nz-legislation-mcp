// Builds ToolDeps backed by a scripted fetch, for tool and server tests.
import { DUMMY_KEY } from "../dummy-key.js";
import { createResponseCache, type CacheLifetimes } from "../../src/api/cache.js";
import { LegislationClient } from "../../src/api/client.js";
import { silentLogger } from "../../src/logger.js";
import { Secret } from "../../src/secret.js";
import { createTextCache } from "../../src/tools/get-provision-text.js";
import type { ToolDeps } from "../../src/tools/shared.js";
import { fakeFetch, type FakeFetch, type Step } from "../api/fake-fetch.js";

export const TEST_KEY = DUMMY_KEY;

/** XML source for tests: maps version_id to fixture text (streamed in small chunks). */
function xmlFrom(documents: Record<string, string>): ToolDeps["xml"] {
  return async function* (versionId: string) {
    const doc = documents[versionId];
    if (doc === undefined) throw new Error(`no XML fixture for ${versionId}`);
    for (let i = 0; i < doc.length; i += 4096) {
      await Promise.resolve();
      yield doc.slice(i, i + 4096);
    }
  };
}

export function deps(
  steps: Step[],
  today = "2026-11-02",
  documents: Record<string, string> = {},
): { deps: ToolDeps; fake: FakeFetch } {
  const fake = fakeFetch(...steps);
  const client = new LegislationClient({
    apiKey: new Secret(TEST_KEY),
    timeoutMs: 5000,
    fetch: fake.fn,
    sleep: () => Promise.resolve(),
  });
  return {
    deps: {
      client,
      logger: silentLogger,
      today: () => today,
      now: Date.now,
      xml: xmlFrom(documents),
    },
    fake,
  };
}

/** A clock for tests: `now()` reads it, `at(ms)` sets it. */
export function testClock(start = 0): { now: () => number; at: (ms: number) => void } {
  let time = start;
  return {
    now: () => time,
    at: (ms) => {
      time = ms;
    },
  };
}

/**
 * ToolDeps with both caches on, as in a running server, all on one clock. `lifetimes` stands
 * for the configured lifetimes; without it the defaults apply. `downloads()` counts XML reads.
 */
export function cachedDeps(
  steps: Step[],
  now: () => number,
  documents: Record<string, string> = {},
  lifetimes?: CacheLifetimes,
): { deps: ToolDeps; fake: FakeFetch; downloads: () => number } {
  const fake = fakeFetch(...steps);
  const client = new LegislationClient({
    apiKey: new Secret(TEST_KEY),
    timeoutMs: 5000,
    fetch: fake.fn,
    sleep: () => Promise.resolve(),
    cache: createResponseCache(now),
    cacheLifetimes: lifetimes,
    now,
  });
  const xml = xmlFrom(documents);
  let downloads = 0;
  return {
    deps: {
      client,
      logger: silentLogger,
      today: () => "2026-11-02",
      now,
      textCache: createTextCache(now),
      cacheLifetimes: lifetimes,
      xml: (versionId, signal) => {
        downloads += 1;
        return xml(versionId, signal);
      },
    },
    fake,
    downloads: () => downloads,
  };
}

export const signal = new AbortController().signal;

/** A versions-list page built from version dates (newest first). */
export function versionsPage(
  workId: string,
  dates: string[],
  total = dates.length,
  page = 1,
): Record<string, unknown> {
  const [type, subtype, year, number] = workId.split("_");
  return {
    page,
    per_page: 100,
    total,
    results: dates.map((date) => ({
      work_id: workId,
      version_id: `${workId}_en_${date}`,
      title: "Example Act 2007",
      legislation_type: "act",
      legislation_status: "in_force",
      act_status: "in_force",
      act_type: subtype,
      administering_agencies: ["Inland Revenue Department"],
      formats: [
        {
          type: "html",
          url: `https://www.legislation.govt.nz/${String(type)}/${String(subtype)}/${String(year)}/${String(number)}/en/${date}/`,
        },
      ],
    })),
  };
}
