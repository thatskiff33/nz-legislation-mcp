import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import { getApiQuota } from "../../src/tools/get-api-quota.js";
import { getLegislation } from "../../src/tools/get-legislation.js";
import { listVersions } from "../../src/tools/list-versions.js";
import { searchLegislation } from "../../src/tools/search-legislation.js";
import {
  classificationFrom,
  cacheNotes,
  cleanText,
  countOf,
  dateTimeInNewZealand,
  isProvisional,
  linksFrom,
  permalink,
  roughAge,
  suffixOf,
  todayInNewZealand,
  ToolInputError,
  versionDate,
  zoneLabel,
} from "../../src/tools/shared.js";
import { fixture } from "../fixtures.js";
import { json, status } from "../api/fake-fetch.js";
import { createResponseCache, FetchTracker, nextMark } from "../../src/api/cache.js";
import { LegislationClient } from "../../src/api/client.js";
import { silentLogger } from "../../src/logger.js";
import { Secret } from "../../src/secret.js";
import { selectVersion } from "../../src/tools/versions.js";
import { cachedDeps, deps, signal, testClock, TEST_KEY, versionsPage } from "./harness.js";

const WORK = "act_public_2007_97";

describe("search_legislation", () => {
  it("returns flattened, schema-valid results with notes", async () => {
    const { deps: d, fake } = deps([json(fixture("search-works"))]);
    const args = searchLegislation.inputSchema.parse({ search_term: "income tax", per_page: 3 });
    const out = await searchLegislation.run(args, d, signal);
    expect(searchLegislation.outputSchema.parse(out)).toEqual(out);
    expect(out.total).toBe(241);
    expect(out.has_more).toBe(true);
    expect(out.results[0]).toMatchObject({
      work_id: "act_public_1914_3",
      title: "Land-tax and Income-tax Act 1914",
      version_date: "1914-07-31",
      legislation_type: "act",
      type_status: "repealed",
      category: "public",
      classification: "principal",
      agency_pilot_record: false,
      provisional_id: false,
      permalink: "https://www.legislation.govt.nz/act/public/1914/3/en/1914-07-31/",
    });
    expect(out.results[0]).not.toHaveProperty("links"); // kept small; get_legislation gives links
    expect(out.notes).toEqual(["Unofficial tool. The official version is on legislation.govt.nz."]);
    expect(fake.calls[0]?.url).toContain("search_term=income+tax");
  });

  it("treats a missing is_latest_version as unknown", async () => {
    const body = structuredClone(fixture("search-works")) as {
      results: { latest_matching_version: Record<string, unknown> }[];
    };
    for (const r of body.results) delete r.latest_matching_version["is_latest_version"];
    const { deps: d } = deps([json(body)]);
    const out = await searchLegislation.run(searchLegislation.inputSchema.parse({}), d, signal);
    expect(out.results[0]?.is_latest_version).toBeNull();
  });

  it("flags agency pilot records and provisional identifiers", async () => {
    const { deps: d } = deps([json(fixture("search-secondary-agency"))]);
    const out = await searchLegislation.run(
      searchLegislation.inputSchema.parse({ legislation_type: "secondary_legislation" }),
      d,
      signal,
    );
    expect(out.results.every((r) => r.agency_pilot_record && r.provisional_id)).toBe(true);
    expect(out.results[0]?.permalink).toBeNull();
    expect(out.notes.join(" ")).toContain("pilot service");
  });
});

describe("list_versions", () => {
  it("returns versions with dates and permalinks", async () => {
    const { deps: d } = deps([json(fixture("work-versions-page1"))]);
    const out = await listVersions.run({ work_id: WORK, per_page: 20 }, d, signal);
    expect(listVersions.outputSchema.parse(out)).toEqual(out);
    expect(out).toMatchObject({ work_id: WORK, total: 206, has_more: true });
    expect(out.versions[0]).toMatchObject({
      version_id: "act_public_2007_97_en_2026-09-04",
      version_date: "2026-09-04",
      permalink: "https://www.legislation.govt.nz/act/public/2007/97/en/2026-09-04/",
    });
    // The API gives /latest/ links for the newest version; we return dated ones.
    expect(out.versions[0]?.links.xml).toBe(
      "https://www.legislation.govt.nz/act/public/2007/97/en/2026-09-04.xml",
    );
    // Nothing came from a cache, so there is nothing to note.
    expect(out.notes).toEqual([]);
  });
});

describe("get_legislation", () => {
  it("gets a specific version by version_id", async () => {
    const { deps: d } = deps([json(fixture("version-historical"))]);
    const out = await getLegislation.run(
      { version_id: "act_public_2007_97_en_2010-04-01" },
      d,
      signal,
    );
    expect(getLegislation.outputSchema.parse(out)).toEqual(out);
    expect(out).toMatchObject({
      version_date: "2010-04-01",
      as_at: null,
      is_latest_version: null,
      newer_versions_exist: null,
    });
  });

  it("flags an agency pilot record fetched by version_id", async () => {
    const id = "secondary-legislation_agency-drafted_2026_~346217_en_2026-10-20";
    const { deps: d } = deps([
      json({
        work_id: "secondary-legislation_agency-drafted_2026_~346217",
        version_id: id,
        title: "Example Code 2026",
        publisher: "Agency",
        legislation_type: "secondary_legislation",
        formats: [{ type: "pdf", url: "https://www.agency.example/code.pdf" }],
      }),
    ]);
    const out = await getLegislation.run({ version_id: id }, d, signal);
    expect(out).toMatchObject({ agency_pilot_record: true, provisional_id: true, permalink: null });
    expect(out.links.pdf).toBe("https://www.agency.example/code.pdf");
    expect(out.notes.join(" ")).toContain("pilot service");
    // The text tools cannot read a provisional ID, so the note points to the links instead.
    expect(out.notes[1]).toBe(
      "This result is metadata and any links, not the text. The text tools cannot read this record; open its links, if it has any.",
    );
    expect(out.notes.join(" ")).not.toContain("get_provision_text");
  });

  it("says a provisional record with no formats has no text here, and has no links", async () => {
    const id = "secondary-legislation_agency-drafted_2026_~346218_en_2026-10-20";
    const { deps: d } = deps([
      json({
        work_id: "secondary-legislation_agency-drafted_2026_~346218",
        version_id: id,
        title: "Example Notice 2026",
        publisher: "Agency",
        legislation_type: "secondary_legislation",
        formats: [],
      }),
    ]);
    const out = await getLegislation.run({ version_id: id }, d, signal);
    expect(getLegislation.outputSchema.parse(out)).toEqual(out);
    expect(out.links).toEqual({});
    expect(out.notes).toContain(
      "This result is metadata and any links, not the text. The text tools cannot read this record; open its links, if it has any.",
    );
  });

  it("defaults as_at to today in NZ and reports newer (future) versions", async () => {
    const { deps: d } = deps([
      json(versionsPage(WORK, ["2027-04-01", "2026-09-04", "2026-07-10"])),
    ]);
    const out = await getLegislation.run({ work_id: WORK }, d, signal);
    expect(out).toMatchObject({
      version_id: `${WORK}_en_2026-09-04`,
      as_at: "2026-11-02",
      is_latest_version: false,
      newer_versions_exist: true,
    });
    expect(out.notes.slice(0, 2)).toEqual([
      "Unofficial tool. The official version is on legislation.govt.nz.",
      "This result is metadata and links, not the text. Read the wording with get_table_of_contents and get_provision_text.",
    ]);
    expect(out.notes.join(" ")).toContain("as_at defaulted to today");
    expect(out.notes.join(" ")).toContain("Newer versions exist");
  });

  it("returns the latest version when it is in force on as_at", async () => {
    const { deps: d } = deps([json(versionsPage(WORK, ["2026-09-04", "2026-07-10"]))]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2026-10-01" }, d, signal);
    expect(out).toMatchObject({ is_latest_version: true, newer_versions_exist: false });
    expect(out.notes).toEqual([
      "Unofficial tool. The official version is on legislation.govt.nz.",
      "This result is metadata and links, not the text. Read the wording with get_table_of_contents and get_provision_text.",
    ]);
  });

  it("says it does not return the text, in its description", () => {
    expect(getLegislation.description).toContain(
      "Get metadata and links for one version of a piece of NZ legislation. It does not return the text: get_table_of_contents gives the structure and get_provision_text the wording (not for agency-published records).",
    );
  });

  it("picks between versions sharing a date by a fixed rule, whatever order the API lists them in", async () => {
    for (const order of [
      ["2008-04-01B", "2008-04-01"],
      ["2008-04-01", "2008-04-01B"],
    ]) {
      const { deps: d } = deps([json(versionsPage(WORK, ["2009-01-01", ...order, "2007-11-01"]))]);
      const out = await getLegislation.run({ work_id: WORK, as_at: "2008-06-30" }, d, signal);
      expect(out.version_id).toBe(`${WORK}_en_2008-04-01B`);
      const notes = out.notes.join(" ");
      expect(notes).toContain("Several versions share the date 2008-04-01");
      // The letter is a tie-break, never described as the later version of the day.
      expect(notes).toContain("is not a reliable sign of which version is later");
      expect(notes).toContain(`${WORK}_en_2008-04-01B was used by a fixed rule`);
      // The way out, if the choice matters.
      expect(notes).toContain(
        "If the difference matters, read the others by version_id, or compare them with compare_versions.",
      );
      expect(notes).not.toContain("last of the day");
    }
  });

  it("judges 'latest' by the same fixed rule, whatever the API order", async () => {
    const { deps: d } = deps([
      json(versionsPage(WORK, ["2026-09-04", "2026-09-04B", "2026-07-10"])),
    ]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2026-10-01" }, d, signal);
    expect(out).toMatchObject({
      version_id: `${WORK}_en_2026-09-04B`,
      is_latest_version: true,
      newer_versions_exist: false,
    });
    expect(out.notes.join(" ")).not.toContain("Newer versions exist");
  });

  it("ignores an unparseable newest entry when judging 'latest'", async () => {
    const { deps: d } = deps([json(versionsPage(WORK, ["2026-02-30", "2026-09-04"]))]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2026-10-01" }, d, signal);
    expect(out).toMatchObject({ version_id: `${WORK}_en_2026-09-04`, is_latest_version: true });
  });

  it("warns when the scan cap may have cut off a same-date group", async () => {
    const pages = Array.from({ length: 20 }, (_, i) =>
      json(
        versionsPage(
          WORK,
          Array.from({ length: 100 }, () => (i === 0 ? "2030-01-01" : "2020-01-01")),
          99_999,
          i + 1,
        ),
      ),
    );
    const { deps: d } = deps(pages);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2025-01-01" }, d, signal);
    expect(out.notes.join(" ")).toContain("only scanned to 2000 versions");
  });

  it("collects same-date versions that spill onto the next page", async () => {
    const page1 = versionsPage(
      WORK,
      [...Array.from({ length: 99 }, () => "2030-01-01"), "2008-04-01"],
      102,
      1,
    );
    const page2 = versionsPage(WORK, ["2008-04-01B", "2007-11-01"], 102, 2);
    const { deps: d, fake } = deps([json(page1), json(page2)]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2008-06-30" }, d, signal);
    expect(out.version_id).toBe(`${WORK}_en_2008-04-01B`);
    expect(fake.calls).toHaveLength(2);
  });

  it("uses stage wording for bills", async () => {
    const page = versionsPage("bill_government_2025_1", ["2026-02-01", "2025-11-01"]);
    for (const r of page["results"] as Record<string, unknown>[]) {
      r["legislation_type"] = "bill";
      r["act_status"] = null;
      r["bill_status"] = "current";
    }
    const { deps: d } = deps([json(page)]);
    const out = await getLegislation.run(
      { work_id: "bill_government_2025_1", as_at: "2025-12-01" },
      d,
      signal,
    );
    const notes = out.notes.join(" ");
    expect(notes).toContain("parliamentary stages");
    expect(notes).toContain("Later stages exist");
    expect(notes).not.toContain("not yet in force");
  });

  it("uses bill wording for an ended status", async () => {
    const page = versionsPage("bill_government_2025_1", ["2025-11-01"]);
    for (const r of page["results"] as Record<string, unknown>[]) {
      r["legislation_type"] = "bill";
      r["act_status"] = null;
      r["bill_status"] = "terminated";
    }
    const { deps: d } = deps([json(page)]);
    const out = await getLegislation.run(
      { work_id: "bill_government_2025_1", as_at: "2026-01-01" },
      d,
      signal,
    );
    const notes = out.notes.join(" ");
    expect(notes).toContain('This bill\'s current status is "terminated"');
    expect(notes).not.toContain("in force on");
  });

  it("warns that status is current when the work has since been repealed", async () => {
    const page = versionsPage(WORK, ["2015-04-01"]);
    for (const r of page["results"] as Record<string, unknown>[]) r["act_status"] = "repealed";
    const { deps: d } = deps([json(page)]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2020-01-01" }, d, signal);
    expect(out.notes.join(" ")).toContain('current status is "repealed"');
  });

  it("mentions possible retrospective amendments when newer versions exist", async () => {
    const { deps: d } = deps([json(versionsPage(WORK, ["2025-04-01", "2024-04-01"]))]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2024-06-30" }, d, signal);
    expect(out.notes.join(" ")).toContain("retrospectively");
  });

  it("reports how many versions were actually scanned at the cap", async () => {
    const pages = Array.from({ length: 20 }, (_, i) => () => {
      const body = versionsPage(WORK, ["2025-01-01"], 99_999, i + 1);
      return new Response(JSON.stringify({ ...body, per_page: 1 }), { status: 200 });
    });
    const { deps: d } = deps(pages);
    await expect(
      getLegislation.run({ work_id: WORK, as_at: "2000-01-01" }, d, signal),
    ).rejects.toThrow("Searched the newest 20 versions");
  });

  it("pages by the API's own per_page and skips unparseable dates", async () => {
    const small = (dates: string[], page: number) => ({
      ...versionsPage(WORK, dates, 4, page),
      per_page: 2,
    });
    const { deps: d, fake } = deps([
      json(small(["2026-01-01", "2025-02-30"], 1)),
      json(small(["2024-01-01", "2023-01-01"], 2)),
    ]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2024-06-30" }, d, signal);
    expect(out.version_id).toBe(`${WORK}_en_2024-01-01`);
    expect(fake.calls).toHaveLength(2);
  });

  it("stops on an empty page", async () => {
    const { deps: d, fake } = deps([
      json(versionsPage(WORK, ["2026-01-01"], 500, 1)),
      json({ page: 2, per_page: 100, total: 500, results: [] }),
    ]);
    await expect(
      getLegislation.run({ work_id: WORK, as_at: "2000-01-01" }, d, signal),
    ).rejects.toThrow(`The earliest version is ${WORK}_en_2026-01-01`);
    expect(fake.calls).toHaveLength(2);
  });

  it("pages back through history to find an old as_at", async () => {
    const page1 = versionsPage(
      WORK,
      Array.from({ length: 100 }, () => "2020-01-01"),
      150,
      1,
    );
    const page2 = versionsPage(WORK, ["2012-04-01", "2009-04-01"], 150, 2);
    const { deps: d, fake } = deps([json(page1), json(page2)]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2010-04-01" }, d, signal);
    expect(out.version_id).toBe(`${WORK}_en_2009-04-01`);
    expect(fake.calls[1]?.url).toContain("page=2");
  });

  it("explains when as_at is before the earliest version", async () => {
    const { deps: d } = deps([json(versionsPage(WORK, ["2008-04-01", "2007-11-01"]))]);
    await expect(
      getLegislation.run({ work_id: WORK, as_at: "1999-01-01" }, d, signal),
    ).rejects.toThrow(
      `No version of ${WORK} is dated on or before 1999-01-01. The earliest version is ${WORK}_en_2007-11-01`,
    );
  });

  it("reports a work with no versions", async () => {
    const { deps: d } = deps([json({ page: 1, per_page: 100, total: 0, results: [] })]);
    await expect(getLegislation.run({ work_id: WORK }, d, signal)).rejects.toBeInstanceOf(
      ToolInputError,
    );
  });

  it("stops at the history page limit", async () => {
    const pages = Array.from({ length: 20 }, (_, i) =>
      json(
        versionsPage(
          WORK,
          Array.from({ length: 100 }, () => "2025-01-01"),
          99_999,
          i + 1,
        ),
      ),
    );
    const { deps: d, fake } = deps(pages);
    await expect(
      getLegislation.run({ work_id: WORK, as_at: "2000-01-01" }, d, signal),
    ).rejects.toThrow("Searched the newest 2000 versions");
    expect(fake.calls).toHaveLength(20);
  });

  it("refuses a direct call without an identifier", async () => {
    const { deps: d } = deps([]);
    await expect(getLegislation.run({}, d, signal)).rejects.toThrow(
      "exactly one of work_id or version_id",
    );
  });

  it.each([
    [{}, "exactly one"],
    [{ work_id: WORK, version_id: `${WORK}_en_2010-04-01` }, "exactly one"],
    [{ version_id: `${WORK}_en_2010-04-01`, as_at: "2020-01-01" }, "as_at only applies"],
    [{ work_id: WORK, as_at: "2020-02-30" }, "Invalid"],
  ])("validates input %j", (input, message) => {
    const r = getLegislation.inputSchema.safeParse(input);
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.message).join(" ")).toContain(message);
  });

  it("propagates API errors", async () => {
    const { deps: d } = deps([status(404)]);
    await expect(
      getLegislation.run({ version_id: `${WORK}_en_1900-01-01` }, d, signal),
    ).rejects.toBeInstanceOf(ApiError);
  });
});

describe("get_api_quota", () => {
  it("says in its description that the figures can be old, and how to tell", () => {
    expect(getApiQuota.description).toContain(
      "Uses the last figures seen; makes no API call. A call answered from this server's cache makes no API request either, so the figures can be a day or more old. observed_at says when they were seen; if resets_at has passed, the quota has reset since then.",
    );
    expect(getApiQuota.outputSchema.shape.observed_at.description).toBe(
      "ISO timestamp of the API response these figures came from.",
    );
  });

  it("reports unknown before any call, and figures after", async () => {
    const { deps: d } = deps([json(fixture("version-latest"))]);
    const before = await getApiQuota.run({}, d, signal);
    expect(getApiQuota.outputSchema.parse(before)).toEqual(before);
    expect(before.known).toBe(false);
    await d.client.getVersion(`${WORK}_en_2026-09-04`);
    const after = await getApiQuota.run({}, d, signal);
    expect(after).toMatchObject({
      known: true,
      daily_limit: 10000,
      remaining: 9876,
      resets_at: new Date(1793617200 * 1000).toISOString(),
    });
  });
});

describe("text helpers", () => {
  it("describes targets for messages", async () => {
    const { describeTarget, suggestLabels } = await import("../../src/tools/text-common.js");
    expect(describeTarget("1", "2")).toBe("clause 1 of schedule 2");
    expect(describeTarget("1", "")).toBe("clause 1 of schedule (unnumbered)");
    expect(describeTarget("CA 1", undefined)).toBe("section CA 1");
    expect(describeTarget(undefined, "")).toBe("schedule (unnumbered)");
    expect(describeTarget(undefined, undefined)).toBe("schedule (unnumbered)");
    expect(describeTarget(undefined, "3")).toBe("schedule 3");
    const outline = ["1", "2", "6", "6A"].map((label) => ({
      kind: "section" as const,
      label,
      heading: "",
      id: null,
      repealed: false,
      depth: 0,
      schedule: null,
      within: [],
    }));
    expect(suggestLabels(outline, "zz")).toEqual(["1", "2", "6", "6A"]);
    const { duplicatesNote } = await import("../../src/tools/text-common.js");
    const [a, b] = outline;
    if (a === undefined || b === undefined) throw new Error("fixture");
    expect(duplicatesNote([{ entry: a, text: "" }], a)).toBeNull();
    expect(
      duplicatesNote(
        [
          { entry: a, text: "" },
          { entry: b, text: "" },
        ],
        a,
      ),
    ).toBe(
      "This label appears 2 times (at the top level; at the top level). Used the one at the top level. Pass part (and subpart) to choose another.",
    );
    const schedule = { ...a, kind: "schedule" as const };
    expect(
      duplicatesNote(
        [
          { entry: schedule, text: "" },
          { entry: b, text: "" },
        ],
        schedule,
      ),
    ).toContain("Duplicated schedules are usually a repealed and a current version.");
    expect(suggestLabels(outline, "  ")).toEqual(["1", "2", "6", "6A"]);
  });
});

describe("shared helpers", () => {
  it("keeps the first link per known format and ignores unknown types", () => {
    expect(
      linksFrom(
        [
          { type: "html", url: "https://a/1" },
          { type: "html", url: "https://a/2" },
          { type: "epub", url: "https://a/3" },
          { type: "pdf_original_scan", url: "https://a/scan.pdf" },
        ],
        "not-a-version-id",
      ),
    ).toEqual({ html: "https://a/1", pdf_original_scan: "https://a/scan.pdf" });
  });

  it("dates website links but never invents formats the API did not offer", () => {
    expect(
      linksFrom(
        [{ type: "pdf", url: "https://www.legislation.govt.nz/act/public/2007/97/en/latest.pdf" }],
        `${WORK}_en_2026-09-04`,
      ),
    ).toEqual({ pdf: "https://www.legislation.govt.nz/act/public/2007/97/en/2026-09-04.pdf" });
  });

  it("keeps agency links for provisional identifiers", () => {
    const id = "secondary-legislation_agency-drafted_~2026_~346285_en_~2026-10-30";
    expect(linksFrom([{ type: "pdf", url: "https://agency.example/x.pdf" }], id)).toEqual({
      pdf: "https://agency.example/x.pdf",
    });
  });

  it("cleans API text: control characters removed, length capped", () => {
    expect(cleanText("  Income\u0000 Tax\nAct  ")).toBe("Income  Tax Act");
    // A two-unit character at the cap is kept whole or dropped, never split.
    const astral = cleanText(`${"x".repeat(498)}\u{1D465}${"y".repeat(10)}`);
    expect(astral).toBe(`${"x".repeat(498)}…`);
    const long = cleanText("x".repeat(600));
    expect(long).toHaveLength(500);
    expect(long.endsWith("…")).toBe(true);
  });

  it("reads the letters after a version date", () => {
    expect(suffixOf(`${WORK}_en_2008-04-01B`)).toBe("B");
    expect(suffixOf("nonsense")).toBe("");
  });

  it("flattens classification for bills and instruments", () => {
    expect(
      classificationFrom({ legislation_type: "bill", bill_type: "member", bill_status: "current" }),
    ).toMatchObject({ category: "member", type_status: "current", administering_agencies: [] });
    expect(
      classificationFrom({
        instrument_type_group: "regulations",
        instrument_status: "in_force",
        instrument_classification: "amendment",
      }),
    ).toMatchObject({
      category: "regulations",
      type_status: "in_force",
      classification: "amendment",
    });
  });

  it("handles unparseable version ids", () => {
    expect(versionDate("nonsense")).toBeNull();
    expect(permalink("nonsense")).toBeNull();
    expect(isProvisional("nonsense")).toBe(false);
  });

  it("computes today in New Zealand across the date line", () => {
    // 2026-11-02T12:30Z is 2026-11-03 01:30 in NZ (NZDT, UTC+13).
    expect(todayInNewZealand(new Date("2026-11-02T12:30:00Z"))).toBe("2026-11-03");
    expect(typeof todayInNewZealand()).toBe("string");
  });

  it.each([
    // Each is 23:30 NZST (UTC+12): a fixed UTC+13 offset would give the next day.
    ["2026-07-01T11:30:00Z", "2026-07-01"], // winter
    ["2026-04-05T11:30:00Z", "2026-04-05"], // the day daylight saving ends
    ["2026-09-26T11:30:00Z", "2026-09-26"], // the night before it starts
  ])("follows New Zealand daylight saving (%s)", (instant, expected) => {
    expect(todayInNewZealand(new Date(instant))).toBe(expected);
  });

  it.each([
    // NZDT is UTC+13, NZST is UTC+12.
    ["2026-12-18T03:10:00Z", "18 December 2026 at 4:10 pm NZDT"],
    ["2026-12-17T11:05:00Z", "18 December 2026 at 12:05 am NZDT"], // just after midnight
    ["2026-12-17T23:00:00Z", "18 December 2026 at 12:00 pm NZDT"], // noon
    ["2026-12-17T22:59:00Z", "18 December 2026 at 11:59 am NZDT"],
    ["2026-07-01T11:30:00Z", "1 July 2026 at 11:30 pm NZST"], // winter: +13 would be 2 July
    ["2026-01-01T00:00:00Z", "1 January 2026 at 1:00 pm NZDT"],
    ["2025-12-31T10:59:00Z", "31 December 2025 at 11:59 pm NZDT"],
    ["2026-02-28T20:07:00Z", "1 March 2026 at 9:07 am NZDT"],
    // Daylight saving ends on 5 April 2026 at 3:00 am NZDT, so 2:30 am happens twice.
    ["2026-04-04T13:30:00Z", "5 April 2026 at 2:30 am NZDT"],
    ["2026-04-04T14:30:00Z", "5 April 2026 at 2:30 am NZST"],
    // It starts on 27 September 2026 at 2:00 am NZST, which becomes 3:00 am NZDT.
    ["2026-09-26T13:59:00Z", "27 September 2026 at 1:59 am NZST"],
    ["2026-09-26T14:00:00Z", "27 September 2026 at 3:00 am NZDT"],
  ])("gives a date and time of day in New Zealand, with its zone (%s)", (instant, expected) => {
    expect(dateTimeInNewZealand(new Date(instant))).toBe(expected);
  });

  it.each([
    ["GMT+13:00", "NZDT"],
    ["GMT+12:00", "NZST"],
    ["UTC+13:00", "NZDT"],
    ["+12:00", "NZST"],
    // Anything else is not guessed at.
    ["GMT+12:45", "NZ time"],
    ["GMT+13", "NZ time"],
    ["GMT-12:00", "NZ time"],
    ["NZDT", "NZ time"],
    ["", "NZ time"],
    [undefined, "NZ time"],
  ])("labels the UTC offset %s as %s", (offset, label) => {
    expect(zoneLabel(offset)).toBe(label);
  });

  it("counts with singular and plural units", () => {
    expect([countOf(1, "hour"), countOf(2, "hour"), countOf(0.5, "day")]).toEqual([
      "1 hour",
      "2 hours",
      "0.5 days",
    ]);
  });

  it.each([
    [-5000, "less than a minute ago"], // the clock was set back
    [0, "less than a minute ago"],
    [59_999, "less than a minute ago"],
    [60_000, "about 1 minute ago"],
    [10 * 60_000, "about 10 minutes ago"],
    [59 * 60_000, "about 59 minutes ago"],
    [59.4 * 60_000, "about 59 minutes ago"],
    // The unit is chosen after rounding: never "60 minutes" or "48 hours".
    [59.5 * 60_000, "about 1 hour ago"],
    [60 * 60_000, "about 1 hour ago"],
    [3 * 60 * 60_000 + 20 * 60_000, "about 3 hours ago"],
    [47 * 60 * 60_000, "about 47 hours ago"],
    [47.4 * 60 * 60_000, "about 47 hours ago"],
    [47.5 * 60 * 60_000, "about 2 days ago"],
    [48 * 60 * 60_000, "about 2 days ago"],
    [6.6 * 24 * 60 * 60_000, "about 7 days ago"],
  ])("gives a rough age for %s ms", (ms, expected) => {
    expect(roughAge(ms)).toBe(expected);
  });
});

describe("the cache note", () => {
  const FETCHED = Date.parse("2026-12-18T03:10:00Z"); // 4:10 pm in New Zealand
  const HOUR = 60 * 60_000;

  it("is absent when nothing came from a cache", () => {
    const tracker = new FetchTracker();
    expect(cacheNotes(tracker, FETCHED)).toEqual([]);
    // Fetched during the call, even if a later step read it back from the cache, and even
    // if the clock was set back in between.
    tracker.record(FETCHED, nextMark());
    tracker.record(FETCHED - HOUR, nextMark());
    expect(cacheNotes(tracker, FETCHED + HOUR)).toEqual([]);
  });

  it("gives the fetch time of the oldest cached part, its rough age, and how to ask again", () => {
    // Two parts were stored before the call started; a third is fetched during it.
    const [older, newer] = [nextMark(), nextMark()];
    const tracker = new FetchTracker();
    tracker.record(FETCHED + 2 * HOUR, newer);
    tracker.record(FETCHED, older);
    tracker.record(FETCHED + 3 * HOUR, nextMark());
    expect(cacheNotes(tracker, FETCHED + 3 * HOUR)).toEqual([
      "Some or all of this result came from this server's cache. The oldest part was fetched from PCO on 18 December 2026 at 4:10 pm NZDT (about 3 hours ago). To ask PCO again, repeat the call with refresh: true.",
    ]);
  });

  it("still gives the note when the clock has been set back to before the part was fetched", () => {
    const stored = nextMark();
    const tracker = new FetchTracker();
    tracker.record(FETCHED, stored);
    expect(cacheNotes(tracker, FETCHED - 60_000)).toEqual([
      "Some or all of this result came from this server's cache. The oldest part was fetched from PCO on 18 December 2026 at 4:10 pm NZDT (less than a minute ago). To ask PCO again, repeat the call with refresh: true.",
    ]);
  });
});

describe("cached results say when they were fetched, and refresh asks PCO again", () => {
  const T0 = Date.parse("2026-12-18T03:10:00Z"); // 18 December 2026 at 4:10 pm NZ time
  const HOUR = 60 * 60_000;
  const cacheNote = (when: string, age: string): string =>
    `Some or all of this result came from this server's cache. The oldest part was fetched from PCO on ${when} NZDT (${age}). To ask PCO again, repeat the call with refresh: true.`;

  it("search_legislation: no note from the network, a note from the cache, a new copy on refresh", async () => {
    const clock = testClock(T0);
    const found = fixture("search-works") as { total: number };
    const { deps: d, fake } = cachedDeps(
      [json(found), json({ ...found, total: found.total + 1 })],
      clock.now,
    );
    const args = { search_term: "income tax" };
    const live = await searchLegislation.run(args, d, signal);
    expect(live.notes.join(" ")).not.toContain("cache");

    clock.at(T0 + 3 * HOUR);
    const cached = await searchLegislation.run(args, d, signal);
    expect(searchLegislation.outputSchema.parse(cached)).toEqual(cached);
    expect(cached.notes.at(-1)).toBe(cacheNote("18 December 2026 at 4:10 pm", "about 3 hours ago"));
    expect(cached.total).toBe(found.total);
    expect(fake.calls).toHaveLength(1);

    // refresh: false is the same as leaving it out.
    await searchLegislation.run({ ...args, refresh: false }, d, signal);
    expect(fake.calls).toHaveLength(1);

    clock.at(T0 + 4 * HOUR);
    const refreshed = await searchLegislation.run({ ...args, refresh: true }, d, signal);
    expect(refreshed.total).toBe(found.total + 1);
    expect(refreshed.notes.join(" ")).not.toContain("cache");
    expect(fake.calls).toHaveLength(2);
    // refresh is an option of the call: it is not sent to the API.
    expect(fake.calls[1]?.url).toBe(fake.calls[0]?.url);
    expect(fake.calls[1]?.url).not.toContain("refresh");

    // The refreshed copy replaced the cached one, with its own fetch time.
    clock.at(T0 + 4 * HOUR + 20 * 60_000);
    const after = await searchLegislation.run(args, d, signal);
    expect(after.total).toBe(found.total + 1);
    expect(after.notes.at(-1)).toBe(
      cacheNote("18 December 2026 at 8:10 pm", "about 20 minutes ago"),
    );
    expect(fake.calls).toHaveLength(2);
  });

  it("list_versions: the same, in a notes field of its own", async () => {
    const clock = testClock(T0);
    const { deps: d, fake } = cachedDeps(
      [
        json(versionsPage(WORK, ["2026-09-04"])),
        json(versionsPage(WORK, ["2026-12-18", "2026-09-04"])),
      ],
      clock.now,
    );
    const live = await listVersions.run({ work_id: WORK }, d, signal);
    expect(live.notes).toEqual([]);

    clock.at(T0 + 26 * 60_000);
    const cached = await listVersions.run({ work_id: WORK }, d, signal);
    expect(listVersions.outputSchema.parse(cached)).toEqual(cached);
    expect(cached.notes).toEqual([
      cacheNote("18 December 2026 at 4:10 pm", "about 26 minutes ago"),
    ]);
    expect(cached.total).toBe(1);

    const refreshed = await listVersions.run({ work_id: WORK, refresh: true }, d, signal);
    expect(refreshed.total).toBe(2);
    expect(refreshed.notes).toEqual([]);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]?.url).not.toContain("refresh");
    expect((await listVersions.run({ work_id: WORK }, d, signal)).total).toBe(2);
    expect(fake.calls).toHaveLength(2);
  });

  it("get_legislation by version_id: the note, and refresh", async () => {
    const clock = testClock(T0);
    const id = `${WORK}_en_2026-09-04`;
    const record = { work_id: WORK, version_id: id, title: "Old title", formats: [] };
    const { deps: d, fake } = cachedDeps(
      [json(record), json({ ...record, title: "New title" })],
      clock.now,
    );
    expect((await getLegislation.run({ version_id: id }, d, signal)).notes).toHaveLength(2);

    // One millisecond inside the default lifetime of 24 hours.
    clock.at(T0 + 24 * HOUR - 1);
    const cached = await getLegislation.run({ version_id: id }, d, signal);
    expect(getLegislation.outputSchema.parse(cached)).toEqual(cached);
    expect(cached.title).toBe("Old title");
    expect(cached.notes).toHaveLength(3);
    expect(cached.notes[2]).toBe(cacheNote("18 December 2026 at 4:10 pm", "about 24 hours ago"));

    const refreshed = await getLegislation.run({ version_id: id, refresh: true }, d, signal);
    expect(refreshed.title).toBe("New title");
    expect(refreshed.notes).toHaveLength(2);
    expect(fake.calls).toHaveLength(2);
    expect((await getLegislation.run({ version_id: id }, d, signal)).title).toBe("New title");
    expect(fake.calls).toHaveLength(2);
  });

  it("get_legislation by work_id: a refresh reads every page from the API, once", async () => {
    const clock = testClock(T0);
    const page = (dates: string[], total: number, n: number) =>
      json(versionsPage(WORK, dates, total, n));
    const hundred = Array.from({ length: 100 }, () => "2030-01-01");
    const { deps: d, fake } = cachedDeps(
      [
        page(hundred, 102, 1),
        page(["2011-04-17", "2011-04-10"], 102, 2),
        page(hundred, 103, 1),
        page(["2011-04-19", "2011-04-17", "2011-04-10"], 103, 2),
      ],
      clock.now,
    );
    const args = { work_id: WORK, as_at: "2011-04-20" };
    expect((await getLegislation.run(args, d, signal)).version_id).toBe(`${WORK}_en_2011-04-17`);

    clock.at(T0 + 2 * HOUR);
    const cached = await getLegislation.run(args, d, signal);
    expect(cached.version_id).toBe(`${WORK}_en_2011-04-17`);
    expect(cached.notes.at(-1)).toBe(cacheNote("18 December 2026 at 4:10 pm", "about 2 hours ago"));
    expect(fake.calls).toHaveLength(2);

    const refreshed = await getLegislation.run({ ...args, refresh: true }, d, signal);
    expect(refreshed.version_id).toBe(`${WORK}_en_2011-04-19`);
    expect(refreshed.notes.join(" ")).not.toContain("cache");
    expect(fake.calls).toHaveLength(4);
  });

  it("an error carries no cache note", async () => {
    const clock = testClock(T0);
    const { deps: d } = cachedDeps([json(versionsPage(WORK, ["2026-09-04"]))], clock.now);
    await getLegislation.run({ work_id: WORK }, d, signal);
    await expect(
      getLegislation.run({ work_id: WORK, as_at: "2000-01-01" }, d, signal),
    ).rejects.toThrow(/use a later as_at\.$/);
  });
});

describe("compareVersionDates", () => {
  it("orders by date only: letters after the date say nothing about order", async () => {
    const { compareVersionDates } = await import("../../src/tools/versions.js");
    const w = "act_public_2007_97_en_";
    expect(compareVersionDates(`${w}2020-01-01`, `${w}2021-01-01`)).toBe(-1);
    expect(compareVersionDates(`${w}2021-01-01`, `${w}2020-01-01`)).toBe(1);
    expect(compareVersionDates(`${w}2020-01-01B`, `${w}2021-01-01`)).toBe(-1);
    expect(compareVersionDates(`${w}2020-01-01`, `${w}2020-01-01B`)).toBe(0);
    expect(compareVersionDates(`${w}2020-01-01B`, `${w}2020-01-01`)).toBe(0);
    expect(compareVersionDates(`${w}2020-01-01Z`, `${w}2020-01-01AA`)).toBe(0);
    expect(compareVersionDates(`${w}2020-01-01`, `${w}2020-01-01`)).toBe(0);
    expect(compareVersionDates("not-an-id", "also-not")).toBe(0);
  });
});

describe("letters after a version date", () => {
  it("resolves a lettered version with no same-date sibling, without a note", async () => {
    // 11 of the 12 lettered versions of the Income Tax Act 2007 were like this on 18 Dec 2026.
    const { deps: d } = deps([
      json(versionsPage(WORK, ["2026-06-06B", "2025-11-27B", "2025-11-13B", "2025-10-22"])),
    ]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2025-12-01" }, d, signal);
    expect(out).toMatchObject({
      version_id: `${WORK}_en_2025-11-27B`,
      version_date: "2025-11-27",
      is_latest_version: false,
      permalink: "https://www.legislation.govt.nz/act/public/2007/97/en/2025-11-27B/",
    });
    expect(out.notes.join(" ")).not.toContain("share the date");
  });

  it("says so in list_versions", () => {
    expect(listVersions.description).toContain("is added to keep IDs unique");
  });
});

describe("a version list that changes while it is read", () => {
  const many = (date: string, count: number): string[] => Array.from({ length: count }, () => date);

  it("reads the list again when two pages disagree, so no version is missed", async () => {
    // Page 1 is from after a publication (total 151) and page 2 from before it (total 150):
    // the version that moved from place 100 to place 101 is on neither.
    const { deps: d, fake } = deps([
      json(versionsPage(WORK, many("2030-01-01", 100), 151, 1)),
      json(versionsPage(WORK, ["2011-04-17", "2011-04-10"], 150, 2)),
      json(versionsPage(WORK, many("2030-01-01", 100), 151, 1)),
      json(versionsPage(WORK, ["2011-04-19", "2011-04-17", "2011-04-10"], 151, 2)),
    ]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2011-04-19" }, d, signal);
    expect(out.version_id).toBe(`${WORK}_en_2011-04-19`);
    expect(out.notes.join(" ")).not.toContain("changed while it was being read");
    expect(fake.calls).toHaveLength(4);
  });

  it("says so, and counts a version once, if the list is still changing on the second read", async () => {
    const page1 = [...many("2030-01-01", 99), "2011-04-19"];
    const { deps: d, fake } = deps([
      json(versionsPage(WORK, page1, 150, 1)),
      json(versionsPage(WORK, ["2011-04-19", "2011-04-17"], 151, 2)),
      json(versionsPage(WORK, page1, 151, 1)),
      json(versionsPage(WORK, ["2011-04-19", "2011-04-17"], 152, 2)),
    ]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2011-04-19" }, d, signal);
    expect(out.version_id).toBe(`${WORK}_en_2011-04-19`);
    const notes = out.notes.join(" ");
    expect(notes).toContain(`The version list of ${WORK} changed while it was being read`);
    // The version shown on both pages is one version, not two sharing a date.
    expect(notes).not.toContain("Several versions share the date");
    // The second read carried on past the mismatch to the end of the list.
    expect(notes).not.toContain("was only scanned to");
    expect(fake.calls).toHaveLength(4);
  });

  it("adds the same caveat to an error if the list is still changing", async () => {
    const { deps: d } = deps([
      json(versionsPage(WORK, many("2030-01-01", 100), 150, 1)),
      json(versionsPage(WORK, ["2011-04-17"], 151, 2)),
      json(versionsPage(WORK, many("2030-01-01", 100), 151, 1)),
      json(versionsPage(WORK, ["2011-04-17"], 152, 2)),
    ]);
    await expect(
      getLegislation.run({ work_id: WORK, as_at: "2000-01-01" }, d, signal),
    ).rejects.toThrow(
      `use a later as_at. The version list of ${WORK} changed while it was being read, so this may be out of date. Try again in a minute.`,
    );
  });

  it("adds the caveat when a still-changing list ends before reaching as_at", async () => {
    // Every page is full and newer than as_at, and the total keeps moving, up to the page limit.
    const pages = (first: number) =>
      Array.from({ length: 20 }, (_, i) =>
        json(versionsPage(WORK, many("2025-01-01", 100), first + i, i + 1)),
      );
    // The ordinary read stops at page 2 (the totals differ); the second read goes to the limit.
    const { deps: d, fake } = deps([...pages(99_000).slice(0, 2), ...pages(99_500)]);
    await expect(
      getLegislation.run({ work_id: WORK, as_at: "2000-01-01" }, d, signal),
    ).rejects.toThrow(
      `Searched the newest 2000 versions of ${WORK} without reaching 2000-01-01. Use list_versions with sort=asc to find older versions, then get_legislation with that version_id. The version list of ${WORK} changed while it was being read, so this may be out of date. Try again in a minute.`,
    );
    expect(fake.calls).toHaveLength(22);
  });

  it("adds the caveat when no version of a still-changing list can be read", async () => {
    // No version_id here has a date that can be read, so there is no version to choose.
    const { deps: d } = deps([
      json(versionsPage(WORK, many("garbage", 100), 150, 1)),
      json(versionsPage(WORK, many("garbage", 50), 151, 2)),
      json(versionsPage(WORK, many("garbage", 100), 151, 1)),
      json(versionsPage(WORK, many("garbage", 52), 152, 2)),
    ]);
    await expect(getLegislation.run({ work_id: WORK }, d, signal)).rejects.toThrow(
      `No versions were found for ${WORK}. The version list of ${WORK} changed while it was being read, so this may be out of date. Try again in a minute.`,
    );
  });
});

describe("version-list pages of different ages", () => {
  const MINUTE = 60_000;
  // One version a day, newest first.
  const day = (n: number): string => new Date(Date.UTC(2020, 0, 1 + n)).toISOString().slice(0, 10);
  const history = (count: number): string[] =>
    Array.from({ length: count }, (_, i) => `${WORK}_en_${day(count - 1 - i)}`);
  /** The date of the version at a place in the list (0 is the newest). */
  const dateAt = (ids: readonly string[], place: number): string => String(ids[place]).slice(-10);

  /**
   * A client over a version list that can change, on a clock the test sets. `calls` lists the
   * pages requested from the API, in order. `tick` is how long each request takes on the clock.
   */
  function setup({ versions = 150, tick = 0, cache = true } = {}) {
    const state = {
      ids: history(versions),
      now: 0,
      calls: [] as number[],
      /** Runs after the request with this number (1 is the first) has been answered. */
      after: new Map<number, () => void>(),
    };
    const fetchPages = ((input: URL) => {
      const page = Number(input.searchParams.get("page"));
      state.calls.push(page);
      state.now += tick;
      const results = state.ids
        .slice((page - 1) * 100, page * 100)
        .map((version_id) => ({ work_id: WORK, version_id, title: "T", formats: [] }));
      const body = JSON.stringify({ results, page, per_page: 100, total: state.ids.length });
      state.after.get(state.calls.length)?.();
      return Promise.resolve(new Response(body));
    }) as unknown as typeof fetch;
    const now = (): number => state.now;
    const client = new LegislationClient({
      apiKey: new Secret(TEST_KEY),
      timeoutMs: 1000,
      cache: cache ? createResponseCache(now) : undefined,
      fetch: fetchPages,
      now,
    });
    const d = { client, logger: silentLogger, today: () => "2030-01-01" };
    return { state, client, d };
  }

  it("reads the cached page again when the pages used were fetched more than a minute apart", async () => {
    const { state, client, d } = setup();
    const hundredth = String(state.ids[99]);
    const asAt = dateAt(state.ids, 99);
    // 0 min: someone lists page 2 on its own, which caches it.
    await client.listVersions({ work_id: WORK, sort: "desc", page: 2, per_page: 100 });
    // A version is published and the oldest is deleted: every version moves down one place,
    // and the total stays 150, so the totals cannot show it.
    state.ids = [`${WORK}_en_2020-06-01`, ...state.ids.slice(0, -1)];
    // 10 min: page 1 comes from the API (the new list) and page 2 from the cache (the old one).
    // The hundredth version is on neither: it left page 1 and has not yet reached the old page 2.
    state.now = 10 * MINUTE;
    const tracker = new FetchTracker();
    const chosen = await selectVersion({ work_id: WORK, as_at: asAt }, d, signal, tracker);
    expect(chosen.record.version_id).toBe(hundredth);
    expect(chosen.notes).toEqual([]);
    // Page 1 from the API; the 10-minute gap is noticed; then only the cached page is read
    // again, because page 1 was fetched a moment ago.
    expect(state.calls).toEqual([2, 1, 2]);
    // Both pages used were fetched during this call, so nothing in the result is a cached part.
    expect(tracker.oldestCached).toBeUndefined();

    // Both pages are now cached at the same time, so the next call uses them as they are.
    state.now = 15 * MINUTE;
    const again = new FetchTracker();
    const cached = await selectVersion({ work_id: WORK, as_at: asAt }, d, signal, again);
    expect(cached.record.version_id).toBe(hundredth);
    expect(state.calls).toEqual([2, 1, 2]);
    expect(again.oldestCached).toBe(10 * MINUTE);
  });

  it("accepts a cached page fetched up to a minute before the rest, and not a millisecond more", async () => {
    for (const [gap, calls] of [
      [MINUTE, [2, 1]],
      [MINUTE + 1, [2, 1, 2]],
    ] as const) {
      const { state, client, d } = setup();
      await client.listVersions({ work_id: WORK, sort: "desc", page: 2, per_page: 100 });
      state.now = gap;
      await selectVersion({ work_id: WORK, as_at: "2020-01-01" }, d, signal, new FetchTracker());
      expect(state.calls, String(gap)).toEqual(calls);
    }
  });

  it("reads the cached page again when its total differs from a live page's", async () => {
    const { state, client, d } = setup();
    const hundredth = String(state.ids[99]);
    await client.listVersions({ work_id: WORK, sort: "desc", page: 2, per_page: 100 });
    // A version is published 30 seconds later: the total goes from 150 to 151.
    state.ids = [`${WORK}_en_2020-06-01`, ...state.ids];
    state.now = 30_000;
    const chosen = await selectVersion(
      { work_id: WORK, as_at: dateAt(state.ids, 100) },
      d,
      signal,
      new FetchTracker(),
    );
    expect(chosen.record.version_id).toBe(hundredth);
    expect(chosen.notes).toEqual([]);
    expect(state.calls).toEqual([2, 1, 2]);
  });

  it("reads every page again when pages it fetched itself disagree, even with a cache", async () => {
    // The clock does not move, so only the reason for the second read decides what it fetches.
    const { state, d } = setup();
    const hundredth = String(state.ids[99]);
    const asAt = dateAt(state.ids, 99);
    // A version is published between the requests for page 1 and page 2.
    state.after.set(1, () => {
      state.ids = [`${WORK}_en_2020-06-01`, ...state.ids];
    });
    const chosen = await selectVersion(
      { work_id: WORK, as_at: asAt },
      d,
      signal,
      new FetchTracker(),
    );
    expect(chosen.record.version_id).toBe(hundredth);
    expect(chosen.notes).toEqual([]);
    // Page 1 said 150 and page 2 said 151: neither is trusted, so both are fetched again.
    expect(state.calls).toEqual([1, 2, 1, 2]);
  });

  it("a stepwise lookup further back costs no more requests than with the cache off", async () => {
    const run = async (cache: boolean): Promise<number[]> => {
      const { state, d } = setup({ versions: 250, cache });
      const lookup = async (place: number): Promise<void> => {
        const chosen = await selectVersion(
          { work_id: WORK, as_at: dateAt(state.ids, place) },
          d,
          signal,
          new FetchTracker(),
        );
        expect(chosen.record.version_id).toBe(state.ids[place]);
        expect(chosen.notes).toEqual([]);
      };
      await lookup(0); // 0 min: the latest version, on page 1
      state.now = 5 * MINUTE;
      await lookup(150); // 5 min: a version on page 2
      state.now = 10 * MINUTE;
      await lookup(220); // 10 min: a version on page 3
      return state.calls;
    };
    // With the cache: each step fetches its new page, then reads again only the older pages.
    expect(await run(true)).toEqual([1, 2, 1, 3, 1, 2]);
    expect(await run(false)).toEqual([1, 1, 2, 1, 2, 3]);
  });

  it("then answers the same lookups from the cache", async () => {
    const { state, d } = setup({ versions: 250 });
    state.now = 10 * MINUTE;
    await selectVersion(
      { work_id: WORK, as_at: dateAt(state.ids, 220) },
      d,
      signal,
      new FetchTracker(),
    );
    expect(state.calls).toEqual([1, 2, 3]);
    state.now = 20 * MINUTE;
    for (const place of [0, 150, 220]) {
      const chosen = await selectVersion(
        { work_id: WORK, as_at: dateAt(state.ids, place) },
        d,
        signal,
        new FetchTracker(),
      );
      expect(chosen.record.version_id).toBe(state.ids[place]);
    }
    expect(state.calls).toEqual([1, 2, 3]);
  });

  it.each([
    ["with the cache off", false, false],
    ["with an empty cache", true, false],
    ["with refresh", true, true],
  ])("does not judge a live read by how long it took, %s", async (_name, cache, refresh) => {
    // Four pages, and every request takes 21 seconds on this clock: 63 seconds first to last.
    const { state, d } = setup({ versions: 350, tick: 21_000, cache });
    const chosen = await selectVersion(
      { work_id: WORK, as_at: dateAt(state.ids, 320), refresh },
      d,
      signal,
      new FetchTracker(),
    );
    expect(chosen.record.version_id).toBe(state.ids[320]);
    expect(chosen.notes).toEqual([]);
    expect(state.calls).toEqual([1, 2, 3, 4]);
  });

  it("reads again, once, pages that were cached more than a minute apart by a slow read", async () => {
    const { state, d } = setup({ versions: 350, tick: 21_000 });
    const asAt = dateAt(state.ids, 320);
    await selectVersion({ work_id: WORK, as_at: asAt }, d, signal, new FetchTracker());
    expect(state.calls).toEqual([1, 2, 3, 4]);
    // An hour later the four cached pages are 63 seconds apart in age, so they are not trusted
    // as one list: each is fetched again, which is what the lookup costs with the cache off.
    state.now += 60 * MINUTE;
    const chosen = await selectVersion(
      { work_id: WORK, as_at: asAt },
      d,
      signal,
      new FetchTracker(),
    );
    expect(chosen.record.version_id).toBe(state.ids[320]);
    expect(chosen.notes).toEqual([]);
    expect(state.calls).toEqual([1, 2, 3, 4, 1, 2, 3, 4]);
  });

  it("judges the second read by its totals only, however long the two reads took", async () => {
    // Every request takes 61 seconds on this clock.
    const { state, client, d } = setup({ versions: 250, tick: 61_000 });
    await client.listVersions({ work_id: WORK, sort: "desc", page: 3, per_page: 100 });
    state.now = 10 * MINUTE;
    // First read: pages 1 and 2 from the API, then the cached page 3, which is 10 minutes
    // older. Second read: pages 1 and 2 are reused and page 3 is fetched, 122 seconds after
    // page 1 was. All three were fetched for this lookup, so they are trusted as one list.
    const chosen = await selectVersion(
      { work_id: WORK, as_at: dateAt(state.ids, 220) },
      d,
      signal,
      new FetchTracker(),
    );
    expect(chosen.record.version_id).toBe(state.ids[220]);
    expect(chosen.notes).toEqual([]);
    expect(state.calls).toEqual([3, 1, 2, 3]);
  });

  it("does not apply the age rule to pages an earlier step of the same call fetched", async () => {
    // As compare_versions does: two lookups in one tool call, sharing its tracker. Every
    // request takes 61 seconds on this clock, so the first lookup's two pages are 61 seconds
    // apart in age when the second lookup reads them back.
    const { state, client, d } = setup({ versions: 150, tick: 61_000 });
    const reads = vi.spyOn(client, "listVersions");
    const tracker = new FetchTracker();
    const first = await selectVersion(
      { work_id: WORK, as_at: dateAt(state.ids, 140) },
      d,
      signal,
      tracker,
    );
    const second = await selectVersion(
      { work_id: WORK, as_at: dateAt(state.ids, 120) },
      d,
      signal,
      tracker,
    );
    expect([first.record.version_id, second.record.version_id]).toEqual([
      state.ids[140],
      state.ids[120],
    ]);
    expect([...first.notes, ...second.notes]).toEqual([]);
    // Each page was asked for once, and nothing in the result is a cached part.
    expect(state.calls).toEqual([1, 2]);
    expect(tracker.oldestCached).toBeUndefined();
    // The second lookup read the two pages once: it was not taken for a list of mixed ages.
    expect(reads).toHaveBeenCalledTimes(4);

    // A later call finds the same two pages cached 61 seconds apart, and reads them again.
    const later = await selectVersion(
      { work_id: WORK, as_at: dateAt(state.ids, 120) },
      d,
      signal,
      new FetchTracker(),
    );
    expect(later.notes).toEqual([]);
    expect(state.calls).toEqual([1, 2, 1, 2]);
  });

  it("a refresh whose pages disagree is read again, like any other read", async () => {
    const hundred = Array.from({ length: 100 }, () => "2030-01-01");
    const { deps: d, fake } = deps([
      json(versionsPage(WORK, hundred, 150, 1)),
      json(versionsPage(WORK, ["2011-04-17"], 151, 2)),
      json(versionsPage(WORK, hundred, 151, 1)),
      json(versionsPage(WORK, ["2011-04-19", "2011-04-17"], 151, 2)),
    ]);
    const out = await getLegislation.run(
      { work_id: WORK, as_at: "2011-04-19", refresh: true },
      d,
      signal,
    );
    expect(out.version_id).toBe(`${WORK}_en_2011-04-19`);
    expect(out.notes.join(" ")).not.toContain("changed while it was being read");
    expect(fake.calls).toHaveLength(4);
  });
});

describe("single source of truth (issue #42)", () => {
  it("builds descriptions and limits from src/domain", async () => {
    const { orList } = await import("../../src/domain/vocabulary.js");
    const { apiErrors } = await import("../../src/api/errors.js");
    expect(orList(["a", "b", "c"])).toBe("a, b or c");
    expect(orList(["a"])).toBe("a");
    expect(orList([])).toBe("");
    expect(getApiQuota.description).toContain("10,000 per day");
    expect(apiErrors.burstLimit().message).toContain("5 minutes (403, limit 2,000 per IP)");
    expect(searchLegislation.description).toContain("per_page up to 50 (default 20)");
  });

  it("tolerates a versions page without per_page (not required by the spec)", async () => {
    const page = versionsPage(WORK, ["2026-09-04"]);
    delete page["per_page"];
    const { deps: d } = deps([json(page)]);
    const out = await listVersions.run({ work_id: WORK, per_page: 50 }, d, signal);
    expect(out.per_page).toBe(50);
    const { deps: d2 } = deps([json(page)]);
    expect((await listVersions.run({ work_id: WORK }, d2, signal)).per_page).toBe(20);
    const { deps: d3 } = deps([json(page)]);
    const chosen = await getLegislation.run({ work_id: WORK, as_at: "2026-10-01" }, d3, signal);
    expect(chosen.version_id).toBe(`${WORK}_en_2026-09-04`);
  });
});
