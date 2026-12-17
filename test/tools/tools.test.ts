import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import { getApiQuota } from "../../src/tools/get-api-quota.js";
import { getLegislation } from "../../src/tools/get-legislation.js";
import { listVersions } from "../../src/tools/list-versions.js";
import { searchLegislation } from "../../src/tools/search-legislation.js";
import {
  classificationFrom,
  cleanText,
  isProvisional,
  linksFrom,
  permalink,
  suffixOf,
  todayInNewZealand,
  ToolInputError,
  versionDate,
} from "../../src/tools/shared.js";
import { fixture } from "../fixtures.js";
import { json, status } from "../api/fake-fetch.js";
import { createResponseCache } from "../../src/api/cache.js";
import { LegislationClient } from "../../src/api/client.js";
import { silentLogger } from "../../src/logger.js";
import { Secret } from "../../src/secret.js";
import { selectVersion } from "../../src/tools/versions.js";
import { deps, signal, TEST_KEY, versionsPage } from "./harness.js";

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
    expect(out.notes).toHaveLength(1);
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
    expect(out).not.toHaveProperty("notes");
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
    expect(out.notes.join(" ")).toContain("as_at defaulted to today");
    expect(out.notes.join(" ")).toContain("Newer versions exist");
  });

  it("returns the latest version when it is in force on as_at", async () => {
    const { deps: d } = deps([json(versionsPage(WORK, ["2026-09-04", "2026-07-10"]))]);
    const out = await getLegislation.run({ work_id: WORK, as_at: "2026-10-01" }, d, signal);
    expect(out).toMatchObject({ is_latest_version: true, newer_versions_exist: false });
    expect(out.notes).toHaveLength(1);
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

  it("is not caught out by cached pages of different ages", async () => {
    // 150 versions, one a day, newest first. Each page is cached on its own clock.
    const day = (n: number): string =>
      new Date(Date.UTC(2020, 0, 1 + n)).toISOString().slice(0, 10);
    let ids = Array.from({ length: 150 }, (_, i) => `${WORK}_en_${day(149 - i)}`);
    let now = 0;
    let calls = 0;
    const fetchPages = ((input: URL) => {
      calls += 1;
      const page = Number(input.searchParams.get("page"));
      const results = ids
        .slice((page - 1) * 100, page * 100)
        .map((version_id) => ({ work_id: WORK, version_id, title: "T", formats: [] }));
      return Promise.resolve(
        new Response(JSON.stringify({ results, page, per_page: 100, total: ids.length })),
      );
    }) as unknown as typeof fetch;
    const client = new LegislationClient({
      apiKey: new Secret(TEST_KEY),
      timeoutMs: 1000,
      cache: createResponseCache(() => now),
      fetch: fetchPages,
      now: () => now,
    });
    const d = { client, logger: silentLogger, today: () => "2020-06-30" };
    const hundredth = String(ids[99]);
    const asAt = hundredth.slice(-10);

    // 0 min: a "latest" call caches page 1 only.
    await selectVersion({ work_id: WORK }, d, signal);
    // 9 min: a historical call reads page 1 from the cache and caches page 2.
    now = 9 * 60_000;
    const before = await selectVersion({ work_id: WORK, as_at: asAt }, d, signal);
    expect(before.record.version_id).toBe(hundredth);
    expect(calls).toBe(2);
    // A new version is published: every older version moves down one place.
    ids = [`${WORK}_en_2020-06-01`, ...ids];
    // 11 min: page 1 has expired and is fetched; page 2 is still the copy from 9 min.
    now = 11 * 60_000;
    const after = await selectVersion({ work_id: WORK, as_at: asAt }, d, signal);
    expect(after.record.version_id).toBe(hundredth);
    expect(after.notes).toEqual([]);
    // One fetch of page 1, then the mismatch, then both pages again from the API.
    expect(calls).toBe(5);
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
