import { describe, expect, it, vi } from "vitest";
import { cacheLifetimes } from "../../src/api/cache.js";
import { xmlErrors } from "../../src/api/errors.js";
import { compareVersions } from "../../src/tools/compare-versions.js";
import { getLegislation } from "../../src/tools/get-legislation.js";
import {
  createTextCache,
  getProvisionText,
  SAME_TOTAL_HINT,
  TEXT_CACHE_MAX_CHARS,
} from "../../src/tools/get-provision-text.js";
import { getTableOfContents } from "../../src/tools/get-table-of-contents.js";
import { ToolInputError, type ToolDeps } from "../../src/tools/shared.js";
import { json } from "../api/fake-fetch.js";
import { bigAct, loadXml } from "../text/xml.js";
import { cachedDeps, deps, signal, testClock, versionsPage } from "./harness.js";

// The note on every text result, pinned word for word so it cannot change or be dropped unseen (#157).
const TEXT_SOURCE_NOTE_TEXT =
  'Text extracted from the official XML on legislation.govt.nz. Formatting is simplified (tables as rows, graphics omitted). Not included: the "Defined in this Act" lists, "Compare" notes and editorial notes. Check the official version on legislation.govt.nz for the exact layout, any graphics and these notes.';

const WORK = "act_public_1976_33";
const V2014 = `${WORK}_en_2014-01-01`;
const V2007 = `${WORK}_en_2007-09-18`;
const WAITANGI = loadXml("waitangi-day-act-1976.xml");
const versionRecord = (id: string) =>
  json({ work_id: WORK, version_id: id, title: "Waitangi Day Act 1976", formats: [] });

describe("get_table_of_contents", () => {
  it("returns the whole outline of a small Act", async () => {
    const { deps: d } = deps([versionRecord(V2014)], "2026-11-02", { [V2014]: WAITANGI });
    const out = await getTableOfContents.run({ version_id: V2014 }, d, signal);
    expect(getTableOfContents.outputSchema.parse(out)).toEqual(out);
    expect(out).toMatchObject({
      title: "Waitangi Day Act 1976",
      total_entries: 9,
      truncated: false,
      scope: "The whole document.",
    });
    expect(out.entries[6]).toEqual({
      kind: "section",
      label: "6A",
      heading: "Relationship with Holidays Act 2003",
      depth: 0,
      schedule: null,
      repealed: false,
      within: [],
      provision_id: "DLM5865754",
    });
  });

  it("summarises a large Act and lists one part on request", async () => {
    const loose =
      "<prov><label>0</label><heading>Preliminary</heading><prov.body><subprov><label/><para><text>x</text></para></subprov></prov.body></prov>";
    const big = bigAct(4, 100, loose);
    const id = "act_public_2099_1_en_2099-01-01";
    const { deps: d } = deps(
      [versionRecord(id), versionRecord(id), versionRecord(id), versionRecord(id)],
      "2026-11-02",
      { [id]: big },
    );
    const top = await getTableOfContents.run({ version_id: id }, d, signal);
    expect(top.entries.map((e) => e.kind)).toEqual([
      "section",
      ...Array.from({ length: 4 }, () => ["part", "subpart"]).flat(),
      "schedule",
    ]);
    expect(top.notes.join(" ")).toContain("Pass part");
    // "2A" is a subpart (of part 2): it is listed by subpart, not by part.
    const part2 = await getTableOfContents.run({ version_id: id, subpart: "2A" }, d, signal);
    expect(part2.entries.filter((e) => e.kind === "section")).toHaveLength(100);
    const asPart = await getTableOfContents.run({ version_id: id, part: "2A" }, d, signal);
    expect(asPart.entries).toEqual([]);
    const missing = await getTableOfContents.run({ version_id: id, part: "Z" }, d, signal);
    expect(missing.entries).toEqual([]);
    expect(missing.notes.join(" ")).toContain("No part Z was found.");
  });

  it("lists subparts when a part is too big, and caps listings without subparts", async () => {
    const id = "act_public_2099_2_en_2099-01-01";
    const { deps: d } = deps([versionRecord(id), versionRecord(id)], "2026-11-02", {
      [id]: bigAct(1, 600),
    });
    const out = await getTableOfContents.run({ version_id: id, part: "Part 1" }, d, signal);
    expect(out.entries.map((e) => `${e.kind}:${e.label}`)).toEqual(["part:1", "subpart:1A"]);
    expect(out.notes.join(" ")).toContain("part 1 has 602 entries, too many to list at once");
    expect(out.notes.join(" ")).toContain("as subpart (with part 1)");
    const sections = Array.from(
      { length: 600 },
      (_, i) => `<prov><label>${String(i + 1)}</label><heading>S</heading></prov>`,
    ).join("");
    const flat = `<act><body><part><label>1</label><heading>Only</heading>${sections}</part></body></act>`;
    const flatId = "act_public_2099_7_en_2099-01-01";
    const { deps: d2 } = deps([versionRecord(flatId)], "x", { [flatId]: flat });
    const capped = await getTableOfContents.run({ version_id: flatId, part: "1" }, d2, signal);
    expect(capped.truncated).toBe(true);
    expect(capped.entries).toHaveLength(500);
  });

  it("falls back to the API title when the XML has none", async () => {
    const id = "act_public_2099_3_en_2099-01-01";
    const { deps: d } = deps([versionRecord(id)], "2026-11-02", { [id]: "<act><body/></act>" });
    const out = await getTableOfContents.run({ version_id: id }, d, signal);
    expect(out.title).toBe("Waitangi Day Act 1976");
  });
});

describe("table of contents with schedules", () => {
  it("lists only body parts for a part filter, not schedule parts with the same label", async () => {
    const id = "act_public_2099_10_en_2099-01-01";
    const xml =
      "<act><body><part><label>A</label><heading>Body A</heading><prov><label>1</label><heading>S</heading></prov></part></body>" +
      "<schedule.group><schedule><label>1</label><heading>Sch</heading><schedule.provisions><part><label>A</label><heading>Sched A</heading><prov><label>1</label><heading>C</heading></prov></part></schedule.provisions></schedule></schedule.group></act>";
    const { deps: d } = deps([versionRecord(id)], "x", { [id]: xml });
    const out = await getTableOfContents.run({ version_id: id, part: "A" }, d, signal);
    expect(out.entries.map((e) => `${e.kind}:${e.heading}`)).toEqual(["part:Body A", "section:S"]);
  });

  it("labels schedule clauses with their schedule", async () => {
    const id = "act_public_2099_9_en_2099-01-01";
    const { deps: d } = deps([versionRecord(id)], "x", {
      [id]: loadXml("synthetic-structures.xml"),
    });
    const out = await getTableOfContents.run({ version_id: id }, d, signal);
    expect(out.entries.find((e) => e.schedule === "1" && e.kind === "section")).toMatchObject({
      label: "1",
      heading: "Application",
    });
  });
});

describe("get_provision_text", () => {
  it("returns a short section as at a date, in one page", async () => {
    const { deps: d } = deps(
      [json(versionsPage(WORK, ["2014-01-01", "2007-09-18"]))],
      "2026-11-02",
      {
        [V2014]: WAITANGI,
      },
    );
    const out = await getProvisionText.run(
      { work_id: WORK, section: "4", max_chars: 1000 },
      d,
      signal,
    );
    expect(getProvisionText.outputSchema.parse(out)).toEqual(out);
    expect(out.provision).toMatchObject({
      kind: "section",
      label: "4",
      heading: "Observance of Waitangi Day",
    });
    expect(out.text.startsWith("4 Observance of Waitangi Day")).toBe(true);
    expect(out.notes[0]).toBe(TEXT_SOURCE_NOTE_TEXT);
    expect(out.notes.join(" ")).toContain("as_at defaulted");
    // Section 4 is shorter than max_chars, so there is no next page.
    expect(out.next_offset).toBeNull();
  });

  it("continues a section from next_offset when the version is chosen by date", async () => {
    const page = (offset?: number) =>
      getProvisionText.run(
        { work_id: WORK, section: "4", max_chars: 50, ...(offset === undefined ? {} : { offset }) },
        deps([json(versionsPage(WORK, ["2014-01-01"]))], "2026-11-02", { [V2014]: WAITANGI }).deps,
        signal,
      );
    const first = await page();
    expect(first.text).toHaveLength(50);
    expect(first.next_offset).toBe(50);
    const second = await page(50);
    expect(second.offset).toBe(50);
    expect(second.text.startsWith(first.text)).toBe(false);
    expect(second.next_offset).toBe(100);
  });

  it("never splits a character across pages", async () => {
    // The rendered text is "1 Symbols\n(1) " (14 characters) then the paragraph, so 985 "a"s put
    // the two halves of the maths symbol at offsets 999 and 1000: across the first page boundary.
    const X = "\u{1D465}";
    const MATHS = `<act><cover><title>Maths Act</title></cover><body><prov><label>1</label><heading>Symbols</heading><prov.body><subprov><label>1</label><para><text>${"a".repeat(985)}${X}${"b".repeat(1500)}</text></para></subprov></prov.body></prov></body></act>`;
    const page = (offset?: number) =>
      getProvisionText.run(
        {
          version_id: V2014,
          section: "1",
          max_chars: 1000,
          ...(offset === undefined ? {} : { offset }),
        },
        deps([versionRecord(V2014)], "2026-11-02", { [V2014]: MATHS }).deps,
        signal,
      );
    const first = await page();
    expect(first.text).toHaveLength(999);
    expect(first.next_offset).toBe(999);
    const second = await page(999);
    expect(second.text.startsWith(X)).toBe(true);
    const full = `1 Symbols\n(1) ${"a".repeat(985)}${X}${"b".repeat(1500)}`;
    expect(first.text + second.text).toBe(full.slice(0, 999 + second.text.length));
    // An offset in the middle of the pair is moved back to the start of the character.
    expect((await page(1000)).offset).toBe(999);
  });

  it("pages long text with next_offset", async () => {
    const { deps: d } = deps([versionRecord(V2014), versionRecord(V2014)], "2026-11-02", {
      [V2014]: WAITANGI,
    });
    const first = await getProvisionText.run(
      { version_id: V2014, schedule: "", max_chars: 1000 },
      d,
      signal,
    );
    expect(first.text).toHaveLength(1000);
    expect(first.next_offset).toBe(1000);
    const second = await getProvisionText.run(
      { version_id: V2014, schedule: "", offset: 1000, max_chars: 50_000 },
      d,
      signal,
    );
    expect(second.next_offset).toBeNull();
    expect(second.offset + second.text.length).toBe(second.total_chars);
  });

  it("explains a missing section with nearby labels", async () => {
    const { deps: d } = deps([versionRecord(V2014)], "2026-11-02", { [V2014]: WAITANGI });
    const run = getProvisionText.run({ version_id: V2014, section: "6B" }, d, signal);
    await expect(run).rejects.toBeInstanceOf(ToolInputError);
    await expect(
      getProvisionText.run(
        { version_id: V2014, section: "6B" },
        deps([versionRecord(V2014)], "x", { [V2014]: WAITANGI }).deps,
        signal,
      ),
    ).rejects.toThrow('Labels near "6B": 6, 6A');
  });

  it("says 'none' when a document has no sections to suggest", async () => {
    const id = "act_public_2099_4_en_2099-01-01";
    const { deps: d } = deps([versionRecord(id)], "x", { [id]: "<act><body/></act>" });
    await expect(getProvisionText.run({ version_id: id, section: "1" }, d, signal)).rejects.toThrow(
      'Labels near "1": none',
    );
  });

  it("clamps an offset past the end and falls back to the API title", async () => {
    const id = "act_public_2099_5_en_2099-01-01";
    const xml =
      "<act><body><prov><label>1</label><heading>H</heading><prov.body><subprov><label/><para><text>Short.</text></para></subprov></prov.body></prov></body></act>";
    const { deps: d } = deps([versionRecord(id)], "x", { [id]: xml });
    const out = await getProvisionText.run(
      { version_id: id, section: "1", offset: 9999 },
      d,
      signal,
    );
    expect(out).toMatchObject({
      text: "",
      offset: out.total_chars,
      next_offset: null,
      title: "Waitangi Day Act 1976",
    });
  });

  it("reads a clause inside a schedule", async () => {
    const id = "act_public_2099_6_en_2099-01-01";
    const { deps: d } = deps([versionRecord(id)], "x", {
      [id]: loadXml("synthetic-structures.xml"),
    });
    const out = await getProvisionText.run(
      { version_id: id, section: "1", schedule: "1" },
      d,
      signal,
    );
    expect(out.provision).toMatchObject({ label: "1", heading: "Application", schedule: "1" });
    expect(out.text).toBe("1 Application\nThis clause applies from 2099.");
  });

  it("notes duplicates and repeals (real extracts)", async () => {
    const id = "act_public_2099_8_en_2099-01-01";
    const real = loadXml("real-extracts.xml");
    const { deps: d } = deps([versionRecord(id), versionRecord(id)], "x", { [id]: real });
    const cz23 = await getProvisionText.run({ version_id: id, section: "CZ 23" }, d, signal);
    expect(cz23.provision.repealed).toBe(false);
    expect(cz23.notes.join(" ")).toContain(
      "This label appears 2 times (in Part C > Subpart CZ (repealed), provision_id DLM3824856; in Part C > Subpart CZ, provision_id DLM4483203). Used the one in Part C > Subpart CZ, provision_id DLM4483203. Pass part (and subpart), or its provision_id, to choose another.",
    );
    const s24 = await getProvisionText.run({ version_id: id, section: "24" }, d, signal);
    expect(s24.provision.repealed).toBe(true);
    expect(s24.notes.join(" ")).toContain("has been repealed");
  });

  it("does not keep text from a document that stopped being readable part-way", async () => {
    // The XML breaks inside the live section 5. What could be read is returned, but its text may
    // be damaged or a later provision with the same label missed, so it must not be kept.
    const broken =
      '<act><body><prov deletion-status="repealed"><label>5</label><heading>Old</heading></prov>' +
      "<prov><label>5</label><heading>New</heading><prov.body><<</prov.body></prov></body></act>";
    const id = "act_public_2099_9_en_2099-01-01";
    let downloads = 0;
    const base = deps([versionRecord(id), versionRecord(id)], "x", { [id]: broken });
    const counting: typeof base.deps.xml = (versionId, s) => {
      downloads += 1;
      return base.deps.xml(versionId, s);
    };
    const cache = createTextCache();
    const d = { ...base.deps, xml: counting, textCache: cache };
    for (let i = 0; i < 2; i += 1) {
      const out = await getProvisionText.run({ version_id: id, section: "5" }, d, signal);
      expect(out.provision).toMatchObject({ label: "5", heading: "New", repealed: false });
      expect(out.notes).toContain(
        "The official XML of this version could not be read to the end, so this text may be incomplete, or a later provision with the same label may have been missed. Try again, or check the version on legislation.govt.nz.",
      );
      expect(out.notes.join(" ")).not.toContain("match");
    }
    expect(downloads).toBe(2);
    expect(cache.size).toBe(0);
  });

  it("does not call a provision repealed on the strength of a document it could not finish", async () => {
    // A repealed section 5, then the XML breaks: a live section 5 may follow, unread.
    const repealed =
      '<prov deletion-status="repealed"><label>5</label><heading>Old</heading></prov>';
    const broken = `<act><body>${repealed}<prov><label>6</label><heading>Next</heading><prov.body><<</prov.body></prov></body></act>`;
    const whole = `<act><body>${repealed}</body></act>`;
    const id = "act_public_2099_9_en_2099-01-01";
    const flat = "This provision has been repealed; only a marker remains in this version.";

    const part = deps([versionRecord(id)], "x", { [id]: broken });
    const out = await getProvisionText.run({ version_id: id, section: "5" }, part.deps, signal);
    expect(out.provision).toMatchObject({ label: "5", heading: "Old", repealed: true });
    expect(out.notes).not.toContain(flat);
    expect(out.notes).toContain(
      "The official XML of this version could not be read to the end. What was found is a repealed marker, but a live provision with the same label later in the document may have been missed, so do not rely on this provision being repealed. Try again, or check the version on legislation.govt.nz.",
    );
    expect(out.notes.join(" ")).not.toContain("match");

    // Read to the end, the same marker is stated plainly, with no caveat.
    const full = deps([versionRecord(id)], "x", { [id]: whole });
    const sure = await getProvisionText.run({ version_id: id, section: "5" }, full.deps, signal);
    expect(sure.provision.repealed).toBe(true);
    expect(sure.notes).toContain(flat);
    expect(sure.notes.join(" ")).not.toContain("could not be read to the end");
  });

  it("does not keep a read that did not find the provision", async () => {
    let downloads = 0;
    const base = deps([versionRecord(V2014), versionRecord(V2014)], "x", { [V2014]: WAITANGI });
    const counting: typeof base.deps.xml = (versionId, s) => {
      downloads += 1;
      return base.deps.xml(versionId, s);
    };
    const cache = createTextCache();
    const d = { ...base.deps, xml: counting, textCache: cache };
    for (let i = 0; i < 2; i += 1) {
      await expect(
        getProvisionText.run({ version_id: V2014, section: "99" }, d, signal),
      ).rejects.toThrow("section 99 was not found");
    }
    expect(cache.size).toBe(0);
    expect(downloads).toBe(2);
  });

  it("reuses rendered text from the cache when paging", async () => {
    let downloads = 0;
    const base = deps([versionRecord(V2014), versionRecord(V2014)], "x", { [V2014]: WAITANGI });
    const counting: typeof base.deps.xml = (versionId, s) => {
      downloads += 1;
      return base.deps.xml(versionId, s);
    };
    const d = { ...base.deps, xml: counting, textCache: createTextCache() };
    const first = await getProvisionText.run(
      { version_id: V2014, schedule: "", max_chars: 1000 },
      d,
      signal,
    );
    await getProvisionText.run(
      { version_id: V2014, schedule: "", max_chars: 1000, offset: first.next_offset ?? 0 },
      d,
      signal,
    );
    expect(downloads).toBe(1);
  });

  it("explains a missing schedule", async () => {
    const { deps: d } = deps([versionRecord(V2014)], "2026-11-02", { [V2014]: WAITANGI });
    await expect(
      getProvisionText.run({ version_id: V2014, schedule: "9" }, d, signal),
    ).rejects.toThrow("schedule 9 was not found");
  });

  it.each([
    [{ version_id: V2014 }, "Provide section, schedule (or both), or provision_id."],
    [{ version_id: V2014, part: "1" }, "Provide section, schedule (or both), or provision_id."],
    [{ version_id: V2014, section: "1; DROP" }, "Use the label as printed"],
    [{ version_id: V2014, section: "1", max_chars: 10 }, "Too small"],
  ])("validates input %j", (input, message) => {
    const r = getProvisionText.inputSchema.safeParse(input);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain(message);
  });
});

describe("compare_versions", () => {
  it("says in its description that same-date versions can be compared either way round", () => {
    expect(compareVersions.description).toContain(
      "Two versions with the same date can be compared by version_id, in either order.",
    );
  });

  const changed = WAITANGI.replace("This Act shall bind the Crown.", "This Act binds the Crown.");

  it("shows a line diff between two versions", async () => {
    const { deps: d } = deps([versionRecord(V2007), versionRecord(V2014)], "2026-11-02", {
      [V2007]: changed,
      [V2014]: WAITANGI,
    });
    const out = await compareVersions.run(
      { work_id: WORK, section: "2", from_version_id: V2007, to_version_id: V2014 },
      d,
      signal,
    );
    expect(compareVersions.outputSchema.parse(out)).toEqual(out);
    expect(out).toMatchObject({
      changed: true,
      lines_added: 1,
      lines_removed: 1,
      same_version: false,
    });
    expect(out.diff).toBe(
      "  2 Act to bind Crown\n- This Act binds the Crown.\n+ This Act shall bind the Crown.",
    );
    expect(out.notes[0]).toBe(TEXT_SOURCE_NOTE_TEXT);
  });

  it("resolves dates and reports when both resolve to the same version", async () => {
    const page = json(versionsPage(WORK, ["2014-01-01", "2007-09-18"]));
    const { deps: d } = deps(
      [page, json(versionsPage(WORK, ["2014-01-01", "2007-09-18"]))],
      "2026-11-02",
      {
        [V2014]: WAITANGI,
      },
    );
    const out = await compareVersions.run(
      { work_id: WORK, section: "2", from_as_at: "2020-01-01" },
      d,
      signal,
    );
    expect(out).toMatchObject({ same_version: true, changed: false, diff: "" });
    expect(out.notes.join(" ")).toContain("same version");
  });

  it("reports a provision added or removed between versions", async () => {
    const without6A = WAITANGI.replace(/<prov [^>]*><label[^>]*>6A<\/label>[\s\S]*?<\/prov>/u, "");
    const { deps: d } = deps([versionRecord(V2007), versionRecord(V2014)], "x", {
      [V2007]: without6A,
      [V2014]: WAITANGI,
    });
    const out = await compareVersions.run(
      { work_id: WORK, section: "6A", from_version_id: V2007, to_version_id: V2014 },
      d,
      signal,
    );
    expect(out.from.found).toBe(false);
    expect(out.notes.join(" ")).toContain("was added");
    expect(out.diff.split("\n").every((l) => l.startsWith("+ "))).toBe(true);

    // Removed: the earlier version has 6A and the later one does not.
    const removed = deps([versionRecord(V2007), versionRecord(V2014)], "x", {
      [V2007]: WAITANGI,
      [V2014]: without6A,
    });
    const back = await compareVersions.run(
      { work_id: WORK, section: "6A", from_version_id: V2007, to_version_id: V2014 },
      removed.deps,
      signal,
    );
    expect(back.notes.join(" ")).toContain("repealed or renumbered");
  });

  it("explains a provision missing from both versions", async () => {
    const { deps: d } = deps([versionRecord(V2007), versionRecord(V2014)], "x", {
      [V2007]: WAITANGI,
      [V2014]: WAITANGI,
    });
    await expect(
      compareVersions.run(
        { work_id: WORK, section: "99", from_version_id: V2007, to_version_id: V2014 },
        d,
        signal,
      ),
    ).rejects.toThrow("not found in either version");
  });

  it("refuses changes too large to diff, but compares long provisions with small changes", async () => {
    const doc = (word: string, n: number) =>
      `<act><body><prov><label>1</label><heading>Long</heading><prov.body><subprov><label/>${Array.from(
        { length: n },
        (_, i) => `<para><text>${word} ${String(i)}</text></para>`,
      ).join("")}</subprov></prov.body></prov></body></act>`;
    const tooBig = deps([versionRecord(V2007), versionRecord(V2014)], "x", {
      [V2007]: doc("old", 2100),
      [V2014]: doc("new", 2100),
    });
    await expect(
      compareVersions.run(
        { work_id: WORK, section: "1", from_version_id: V2007, to_version_id: V2014 },
        tooBig.deps,
        signal,
      ),
    ).rejects.toThrow("too long to compare");

    // 5,000 lines with one change near the end: still compared, and the change is visible.
    const long = doc("same", 5000);
    const small = deps([versionRecord(V2007), versionRecord(V2014)], "x", {
      [V2007]: long,
      [V2014]: long.replace("same 4990<", "changed 4990<"),
    });
    const out = await compareVersions.run(
      { work_id: WORK, section: "1", from_version_id: V2007, to_version_id: V2014 },
      small.deps,
      signal,
    );
    expect(out.diff).toBe(
      "  same 4988\n  same 4989\n- same 4990\n+ changed 4990\n  same 4991\n  same 4992",
    );
  });

  it("truncates very long diffs", async () => {
    const paras = (word: string) =>
      Array.from(
        { length: 1500 },
        (_, i) => `<para><text>${word} ${String(i)} ${"x".repeat(20)}</text></para>`,
      ).join("");
    const doc = (word: string) =>
      `<act><body><prov><label>1</label><heading>L</heading><prov.body><subprov><label/>${paras(word)}</subprov></prov.body></prov></body></act>`;
    const { deps: d } = deps([versionRecord(V2007), versionRecord(V2014)], "x", {
      [V2007]: doc("old"),
      [V2014]: doc("new"),
    });
    const out = await compareVersions.run(
      { work_id: WORK, section: "1", from_version_id: V2007, to_version_id: V2014 },
      d,
      signal,
    );
    expect(out.diff_truncated).toBe(true);
    expect(out.diff.length).toBeLessThanOrEqual(30_000);
  });

  it.each([
    [{ work_id: WORK, section: "1" }, "exactly one of from_as_at or from_version_id"],
    [
      { work_id: WORK, from_as_at: "2020-01-01" },
      "Provide section, schedule (or both), or provision_id.",
    ],
    [
      {
        work_id: WORK,
        section: "1",
        from_as_at: "2020-01-01",
        to_as_at: "2021-01-01",
        to_version_id: V2014,
      },
      "at most one",
    ],
    [
      { work_id: WORK, section: "1", from_version_id: "act_public_2007_97_en_2010-04-01" },
      "must be a version of",
    ],
  ])("validates input %j", (input, message) => {
    const r = compareVersions.inputSchema.safeParse(input);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain(message);
  });
});

describe("version safety and truncation (issue #40)", () => {
  const SYNTH_ID = "act_public_2099_5_en_2099-01-01";

  it("lists one schedule's clauses with the schedule filter", async () => {
    const { deps: d } = deps([versionRecord(SYNTH_ID), versionRecord(SYNTH_ID)], "x", {
      [SYNTH_ID]: loadXml("synthetic-structures.xml"),
    });
    const one = await getTableOfContents.run({ version_id: SYNTH_ID, schedule: "1" }, d, signal);
    expect(one.entries.map((e) => `${e.kind}:${e.label}:${String(e.schedule)}`)).toEqual([
      "schedule:1:null",
      "section:1:1",
    ]);
    expect(one.scope).toBe("Everything in schedule 1.");
    const none = await getTableOfContents.run({ version_id: SYNTH_ID, schedule: "9" }, d, signal);
    expect(none.entries).toEqual([]);
    expect(none.notes.join(" ")).toContain('No schedule labelled "9"');
  });

  it("names an unnumbered schedule and refuses part with schedule", async () => {
    const { deps: d } = deps([versionRecord(V2014)], "x", { [V2014]: WAITANGI });
    const out = await getTableOfContents.run({ version_id: V2014, schedule: "" }, d, signal);
    expect(out.scope).toBe("Everything in schedule (unnumbered).");
    expect(out.entries[0]?.kind).toBe("schedule");
    const both = getTableOfContents.inputSchema.safeParse({
      version_id: V2014,
      part: "1",
      schedule: "1",
    });
    expect(both.success).toBe(false);
    expect(JSON.stringify(both.error?.issues)).toContain(
      "Give part/subpart or schedule, not both.",
    );
  });

  it("explains a capped listing", async () => {
    const sections = Array.from(
      { length: 600 },
      (_, i) => `<prov><label>${String(i + 1)}</label><heading>S</heading></prov>`,
    ).join("");
    const flat = `<act><body><part><label>1</label><heading>Only</heading>${sections}</part></body></act>`;
    const flatId = "act_public_2099_7_en_2099-01-01";
    const { deps: d } = deps([versionRecord(flatId)], "x", { [flatId]: flat });
    const capped = await getTableOfContents.run({ version_id: flatId, part: "1" }, d, signal);
    expect(capped.truncated).toBe(true);
    expect(capped.notes.join(" ")).toContain("Only the first 500 of 601 matching entries");
  });

  it("gives continue_with to pin later pages to one version, with a note for date paging", async () => {
    const LONG = WAITANGI.replace("Observance of Waitangi Day", `Observance ${"x".repeat(2200)}`);
    const page = (args: { work_id?: string; version_id?: string; offset?: number }) =>
      getProvisionText.run(
        { section: "4", max_chars: 1000, ...args },
        deps(
          [
            args.version_id === undefined
              ? json(versionsPage(WORK, ["2014-01-01"]))
              : versionRecord(V2014),
          ],
          "2026-11-02",
          { [V2014]: LONG },
        ).deps,
        signal,
      );
    const first = await page({ work_id: WORK });
    expect(first.continue_with).toEqual({
      version_id: V2014,
      offset: 1000,
      max_chars: 1000,
      section: "4",
    });
    expect(first.notes.join(" ")).not.toContain("chosen by date");
    // A middle page chosen by date: told to pin the version.
    const middle = await page({ work_id: WORK, offset: 1000 });
    expect(middle.notes.join(" ")).toContain(`continue with version_id ${V2014}`);
    expect(middle.continue_with).toEqual({
      version_id: V2014,
      offset: 2000,
      max_chars: 1000,
      section: "4",
    });
    // The last page chosen by date: nothing to continue, just a check.
    const last = await page({ work_id: WORK, offset: 2000 });
    expect(last.continue_with).toBeNull();
    expect(last.notes.join(" ")).toContain("check it matches your first page");
    expect(last.notes.join(" ")).not.toContain("continue with version_id");
    const pinned = await page({ version_id: V2014, offset: 1000 });
    expect(pinned.notes.join(" ")).not.toContain("chosen by date");
    expect(pinned.text).toBe(middle.text);
  });

  it("gives the default page size in continue_with, which passes back as valid input", async () => {
    const LONG = WAITANGI.replace("Observance of Waitangi Day", `Observance ${"x".repeat(16_000)}`);
    const first = await getProvisionText.run(
      { version_id: V2014, section: "4" },
      deps([versionRecord(V2014)], "2026-11-02", { [V2014]: LONG }).deps,
      signal,
    );
    expect(first.continue_with).toEqual({
      version_id: V2014,
      offset: 15_000,
      max_chars: 15_000,
      section: "4",
    });
    expect(getProvisionText.inputSchema.safeParse(first.continue_with).success).toBe(true);
  });

  it("refuses a comparison whose versions or dates are the wrong way round", async () => {
    const { deps: d } = deps([versionRecord(V2014), versionRecord(V2007)], "x", {
      [V2007]: WAITANGI,
      [V2014]: WAITANGI,
    });
    await expect(
      compareVersions.run(
        { work_id: WORK, section: "4", from_version_id: V2014, to_version_id: V2007 },
        d,
        signal,
      ),
    ).rejects.toThrow(
      `The "from" version (${V2014}) is later than the "to" version (${V2007}). Swap them`,
    );
    const dates = compareVersions.inputSchema.safeParse({
      work_id: WORK,
      section: "4",
      from_as_at: "2026-01-01",
      to_as_at: "2021-01-01",
    });
    expect(dates.success).toBe(false);
    expect(JSON.stringify(dates.error?.issues)).toContain(
      "from_as_at (2026-01-01) is later than to_as_at (2021-01-01)",
    );
  });

  it("says when a defaulted 'to' (today) is earlier than 'from', and accepts equal dates", async () => {
    const { deps: d } = deps(
      [versionRecord(V2014), json(versionsPage(WORK, ["2007-09-18"]))],
      "2026-11-02",
      { [V2007]: WAITANGI, [V2014]: WAITANGI },
    );
    await expect(
      compareVersions.run({ work_id: WORK, section: "4", from_version_id: V2014 }, d, signal),
    ).rejects.toThrow(`which "to" defaulted to. Pass a later to_as_at or to_version_id`);
    const same = compareVersions.inputSchema.safeParse({
      work_id: WORK,
      section: "4",
      from_as_at: "2021-01-01",
      to_as_at: "2021-01-01",
    });
    expect(same.success).toBe(true);
  });

  it("compares versions that share a date either way round, with a note", async () => {
    // A letter after the date is not read as an order in time (docs/api-notes.md).
    const V2014B = `${WORK}_en_2014-01-01B`;
    for (const [fromId, toId] of [
      [V2014B, V2014],
      [V2014, V2014B],
    ] as const) {
      const { deps: d } = deps([versionRecord(fromId), versionRecord(toId)], "x", {
        [V2014]: WAITANGI,
        [V2014B]: WAITANGI.replace("This Act shall bind the Crown.", "This Act binds the Crown."),
      });
      const out = await compareVersions.run(
        { work_id: WORK, section: "2", from_version_id: fromId, to_version_id: toId },
        d,
        signal,
      );
      expect(out).toMatchObject({ same_version: false, changed: true });
      const notes = out.notes.join(" ");
      expect(notes).toContain(`Both versions have the same date (${fromId} and ${toId})`);
      expect(notes).toContain("is not a reliable sign of which version came first");
    }
  });

  it("does not call a provision added or repealed between versions that share a date", async () => {
    const V2014B = `${WORK}_en_2014-01-01B`;
    const without6A = WAITANGI.replace(/<prov [^>]*><label[^>]*>6A<\/label>[\s\S]*?<\/prov>/u, "");
    for (const [fromId, toId] of [
      [V2014B, V2014],
      [V2014, V2014B],
    ] as const) {
      const { deps: d } = deps([versionRecord(fromId), versionRecord(toId)], "x", {
        [V2014]: without6A,
        [V2014B]: WAITANGI,
      });
      const out = await compareVersions.run(
        { work_id: WORK, section: "6A", from_version_id: fromId, to_version_id: toId },
        d,
        signal,
      );
      const notes = out.notes.join(" ");
      // The same words whichever way round the two are given.
      expect(notes).toContain(`section 6A is in ${V2014B} but not in ${V2014}.`);
      expect(notes).not.toMatch(/earlier version|later version|was added|repealed or renumbered/u);
    }
  });

  it("warns when either version could not be read to the end", async () => {
    const broken =
      "<act><body><prov><label>2</label><heading>New</heading><prov.body><<</prov.body></prov></body></act>";
    for (const [from, to] of [
      [broken, WAITANGI],
      [WAITANGI, broken],
    ] as const) {
      const { deps: d } = deps([versionRecord(V2007), versionRecord(V2014)], "x", {
        [V2007]: from,
        [V2014]: to,
      });
      const out = await compareVersions.run(
        { work_id: WORK, section: "2", from_version_id: V2007, to_version_id: V2014 },
        d,
        signal,
      );
      expect(out.notes.join(" ")).toContain(
        "at least one of these versions could not be read to the end",
      );
    }
  });

  it("gives no same-date note when both sides are one version", async () => {
    const { deps: d } = deps([versionRecord(V2014), versionRecord(V2014)], "x", {
      [V2014]: WAITANGI,
    });
    const out = await compareVersions.run(
      { work_id: WORK, section: "2", from_version_id: V2014, to_version_id: V2014 },
      d,
      signal,
    );
    expect(out.same_version).toBe(true);
    expect(out.notes.join(" ")).not.toContain("have the same date");
    expect(out.notes.join(" ")).not.toContain("could not be read to the end");
  });

  it("explains a capped schedule listing", async () => {
    const clauses = Array.from(
      { length: 600 },
      (_, i) => `<prov><label>${String(i + 1)}</label><heading>C</heading></prov>`,
    ).join("");
    const xml = `<act><body/><schedule.group><schedule><label>1</label><heading>Big</heading><schedule.provisions>${clauses}</schedule.provisions></schedule></schedule.group></act>`;
    const id = "act_public_2099_8_en_2099-01-01";
    const { deps: d } = deps([versionRecord(id)], "x", { [id]: xml });
    const out = await getTableOfContents.run({ version_id: id, schedule: "1" }, d, signal);
    expect(out.truncated).toBe(true);
    expect(out.notes.join(" ")).toContain("entries in this schedule are listed");
  });

  it("keeps the notes from both sides, labelled", async () => {
    const V2007B = `${WORK}_en_2007-09-18B`;
    const { deps: d } = deps(
      [json(versionsPage(WORK, ["2007-09-18B", "2007-09-18"])), versionRecord(V2014)],
      "x",
      { [V2007B]: WAITANGI, [V2014]: WAITANGI },
    );
    const out = await compareVersions.run(
      { work_id: WORK, section: "4", from_as_at: "2010-01-01", to_version_id: V2014 },
      d,
      signal,
    );
    expect(
      out.notes.some((n) => n.startsWith("From: Several versions share the date 2007-09-18")),
    ).toBe(true);
    // The "to" side was chosen by version_id, so it adds no notes.
    expect(out.notes.some((n) => n.startsWith("To: "))).toBe(false);
  });

  it("labels the to side's notes too", async () => {
    const { deps: d } = deps(
      [versionRecord(V2007), json(versionsPage(WORK, ["2014-01-01"]))],
      "2026-11-02",
      { [V2007]: WAITANGI, [V2014]: WAITANGI },
    );
    const out = await compareVersions.run(
      { work_id: WORK, section: "4", from_version_id: V2007 },
      d,
      signal,
    );
    expect(out.notes.some((n) => n.startsWith("To: as_at defaulted to today"))).toBe(true);
  });

  it("cuts a long diff at a whole line, or inside one very long line at a safe point", async () => {
    const paras = (word: string) =>
      Array.from(
        { length: 1500 },
        (_, i) => `<para><text>${word} ${String(i)} ${"x".repeat(20)}</text></para>`,
      ).join("");
    const doc = (body: string) =>
      `<act><body><prov><label>1</label><heading>L</heading><prov.body><subprov><label/>${body}</subprov></prov.body></prov></body></act>`;
    const run = async (before: string, after: string) =>
      compareVersions.run(
        { work_id: WORK, section: "1", from_version_id: V2007, to_version_id: V2014 },
        deps([versionRecord(V2007), versionRecord(V2014)], "x", {
          [V2007]: doc(before),
          [V2014]: doc(after),
        }).deps,
        signal,
      );
    const many = await run(paras("old"), paras("new"));
    expect(many.diff_truncated).toBe(true);
    expect(many.diff.length).toBeLessThanOrEqual(30_000);
    for (const line of many.diff.split("\n")) {
      expect(line).toMatch(/^(?:[-+] (?:old|new) \d+ x{20}| {2}.*|…)$/u);
    }
    expect(many.notes.join(" ")).toMatch(/The diff was cut .*: \d+ of \d+ diff lines are shown/u);
    // The counts cover the whole comparison, not just the lines shown.
    const shown = many.diff.split("\n").filter((line) => line.startsWith("+ ")).length;
    expect(many.lines_added).toBeGreaterThan(shown);
    expect(many.notes.join(" ")).toContain("lines_added and lines_removed still count the whole");
    const long = await run(
      `<para><text>${"a".repeat(40_000)}</text></para>`,
      `<para><text>${"b".repeat(40_000)}</text></para>`,
    );
    expect(long.diff_truncated).toBe(true);
    expect(long.diff.endsWith("a … [line cut]")).toBe(true);
    expect(long.diff).toHaveLength(30_000 + " … [line cut]".length);
    expect(long.diff.split("\n")[1]?.startsWith("- aaa")).toBe(true);
    expect(long.notes.join(" ")).toContain(
      "1 of 3 diff lines are shown in full, and the last line shown is cut part-way",
    );
  });
});

describe("the rendered-text cache", () => {
  it("stays within its size budget when filled with the largest renderings", () => {
    const cache = createTextCache();
    const rendering = (i: number) => ({
      title: `Act ${String(i)}`,
      matches: [],
      found: null,
      text: "x".repeat(2_000_000),
      outline: [],
    });
    for (let i = 0; i < 40; i += 1) {
      cache.set(String(i), rendering(i), 60_000);
      expect(cache.weight).toBeLessThanOrEqual(TEXT_CACHE_MAX_CHARS);
    }
    expect(cache.size).toBe(15);
    expect(cache.read("39")).toBeDefined();
    expect(cache.read("0")).toBeUndefined();
  });

  it("keeps at most 50 renderings, dropping the least recently used", () => {
    const cache = createTextCache();
    const rendering = { title: "T", matches: [], found: null, text: "x", outline: [] };
    for (let i = 0; i <= 50; i += 1) cache.set(String(i), rendering, 60_000);
    expect(cache.size).toBe(50);
    expect(cache.read("0")).toBeUndefined();
    expect(cache.read("1")).toBeDefined();
    expect(cache.read("50")).toBeDefined();
  });

  it("uses the clock it is given", () => {
    const clock = testClock(1000);
    const cache = createTextCache(clock.now);
    cache.set("a", { title: "T", matches: [], found: null, text: "x", outline: [] }, 500);
    expect(cache.read("a")?.storedAt).toBe(1000);
    clock.at(1500);
    expect(cache.read("a")).toBeUndefined();
  });
});

describe("cached text says when it was fetched, and refresh replaces it", () => {
  const T0 = Date.parse("2026-12-18T03:10:00Z"); // 18 December 2026 at 4:10 pm NZDT
  const HOUR = 60 * 60_000;
  const cacheNote = (when: string, age: string): string =>
    `Some or all of this result came from this server's cache. The oldest part was fetched from PCO on ${when} NZDT (${age}). To ask PCO again, repeat the call with refresh: true.`;
  const changed = WAITANGI.replace("This Act shall bind the Crown.", "This Act binds the Crown.");
  const section = (label: string, more: object = {}) => ({
    version_id: V2014,
    section: label,
    ...more,
  });

  it.each([
    ["by default: 7 days", undefined, 7 * 24 * HOUR],
    ["as configured: 2 hours", cacheLifetimes({ current: 1, text: 2 }), 2 * HOUR],
    ["as configured: 400 hours", cacheLifetimes({ current: 1, text: 400 }), 400 * HOUR],
  ])("keeps rendered text for the lifetime given, %s", async (_name, lifetimes, lifetimeMs) => {
    const clock = testClock(T0);
    const records = Array.from({ length: 3 }, () => versionRecord(V2014));
    const { deps: d, downloads } = cachedDeps(records, clock.now, { [V2014]: WAITANGI }, lifetimes);
    const first = await getProvisionText.run(section("2"), d, signal);
    expect(downloads()).toBe(1);

    clock.at(T0 + lifetimeMs - 1);
    const kept = await getProvisionText.run(section("2"), d, signal);
    expect(kept.text).toBe(first.text);
    expect(kept.notes.join(" ")).toContain("fetched from PCO on 18 December 2026 at 4:10 pm");
    expect(downloads()).toBe(1);

    clock.at(T0 + lifetimeMs);
    await getProvisionText.run(section("2"), d, signal);
    expect(downloads()).toBe(2);
  });

  it("gives the fetch time of the oldest cached part, whichever part that is", async () => {
    const clock = testClock(T0);
    const {
      deps: d,
      fake,
      downloads,
    } = cachedDeps([versionRecord(V2014), versionRecord(V2014)], clock.now, { [V2014]: WAITANGI });
    // 4:10 pm: the version record and section 2 are fetched.
    const live = await getProvisionText.run(section("2"), d, signal);
    expect(live.notes.join(" ")).not.toContain("cache");

    // 6:10 pm: section 4 is fetched; the record is the cached one from 4:10 pm.
    clock.at(T0 + 2 * HOUR);
    const four = await getProvisionText.run(section("4"), d, signal);
    expect(getProvisionText.outputSchema.parse(four)).toEqual(four);
    expect(four.notes.at(-1)).toBe(cacheNote("18 December 2026 at 4:10 pm", "about 2 hours ago"));
    expect(four.notes.filter((note) => note.includes("cache"))).toHaveLength(1);

    // 7:10 pm: the record is fetched again, so it is now the newest part.
    clock.at(T0 + 3 * HOUR);
    await getProvisionText.run(section("2", { refresh: true }), d, signal);
    expect(fake.calls).toHaveLength(2);
    expect(downloads()).toBe(3);

    // 8:10 pm: for section 4 the oldest part is its text (6:10 pm), not the record (7:10 pm).
    clock.at(T0 + 4 * HOUR);
    const again = await getProvisionText.run(section("4"), d, signal);
    expect(again.notes.at(-1)).toBe(cacheNote("18 December 2026 at 6:10 pm", "about 2 hours ago"));
    expect(fake.calls).toHaveLength(2);
    expect(downloads()).toBe(3);
  });

  it("refresh reads the record and the text again, and keeps the new copies", async () => {
    const clock = testClock(T0);
    const documents = { [V2014]: changed };
    const {
      deps: d,
      fake,
      downloads,
    } = cachedDeps([versionRecord(V2014), versionRecord(V2014)], clock.now, documents);
    const first = await getProvisionText.run(section("2"), d, signal);
    expect(first.text).toContain("This Act binds the Crown.");

    // PCO corrects the version in place. The cached text does not show it.
    documents[V2014] = WAITANGI;
    clock.at(T0 + HOUR);
    const cached = await getProvisionText.run(section("2"), d, signal);
    expect(cached.text).toBe(first.text);
    expect(cached.notes.at(-1)).toBe(cacheNote("18 December 2026 at 4:10 pm", "about 1 hour ago"));
    expect([fake.calls.length, downloads()]).toEqual([1, 1]);

    const refreshed = await getProvisionText.run(section("2", { refresh: true }), d, signal);
    expect(refreshed.text).toContain("This Act shall bind the Crown.");
    expect(refreshed.notes.join(" ")).not.toContain("cache");
    expect([fake.calls.length, downloads()]).toEqual([2, 2]);

    clock.at(T0 + 2 * HOUR);
    const after = await getProvisionText.run(section("2"), d, signal);
    expect(after.text).toBe(refreshed.text);
    expect(after.notes.at(-1)).toBe(cacheNote("18 December 2026 at 5:10 pm", "about 1 hour ago"));
    expect([fake.calls.length, downloads()]).toEqual([2, 2]);
  });

  it("does not carry refresh into the next page, which reuses the refreshed text", async () => {
    const LONG = WAITANGI.replace("Observance of Waitangi Day", `Observance ${"x".repeat(3000)}`);
    const clock = testClock(T0);
    const {
      deps: d,
      fake,
      downloads,
    } = cachedDeps([versionRecord(V2014)], clock.now, {
      [V2014]: LONG,
    });
    const first = await getProvisionText.run(
      section("4", { max_chars: 1000, refresh: true }),
      d,
      signal,
    );
    expect(first.continue_with).toEqual({
      version_id: V2014,
      offset: 1000,
      max_chars: 1000,
      section: "4",
    });
    clock.at(T0 + 60_000);
    const next = await getProvisionText.run(
      getProvisionText.inputSchema.parse(first.continue_with),
      d,
      signal,
    );
    expect(next.offset).toBe(1000);
    expect(next.notes.at(-1)).toBe(cacheNote("18 December 2026 at 4:10 pm", "about 1 minute ago"));
    expect([fake.calls.length, downloads()]).toEqual([1, 1]);
  });

  it.each([
    [
      "is no longer found",
      "<act><body><prov><label>9</label><heading>Other</heading><prov.body><subprov><label/><para><text>x</text></para></subprov></prov.body></prov></body></act>",
    ],
    [
      "cannot be read to the end",
      "<act><body><prov><label>2</label><heading>New</heading><prov.body><<</prov.body></prov></body></act>",
    ],
  ])("a refresh ends the cached copy even when the provision %s", async (_name, later) => {
    const clock = testClock(T0);
    const documents = { [V2014]: WAITANGI };
    const { deps: d, downloads } = cachedDeps(
      Array.from({ length: 2 }, () => versionRecord(V2014)),
      clock.now,
      documents,
    );
    await getProvisionText.run(section("2"), d, signal);
    documents[V2014] = later;
    clock.at(T0 + 1);
    // The refresh cannot be kept (not found, or part-read): its outcome is its own business.
    await getProvisionText.run(section("2", { refresh: true }), d, signal).catch(() => undefined);
    expect(downloads()).toBe(2);
    // What matters is that the copy from before is not served afterwards.
    documents[V2014] = WAITANGI;
    const after = await getProvisionText.run(section("2"), d, signal);
    expect(after.text).toContain("This Act shall bind the Crown.");
    expect(downloads()).toBe(3);
  });

  it("a refresh uses nothing stored before the call started, even in the same millisecond", async () => {
    const clock = testClock(T0);
    const {
      deps: d,
      fake,
      downloads,
    } = cachedDeps([versionRecord(V2014), versionRecord(V2014)], clock.now, { [V2014]: WAITANGI });
    await getProvisionText.run(section("2"), d, signal);
    // The clock has not moved, but the copies were stored before this call started.
    const refreshed = await getProvisionText.run(section("2", { refresh: true }), d, signal);
    expect(refreshed.notes.join(" ")).not.toContain("cache");
    expect([fake.calls.length, downloads()]).toEqual([2, 2]);
  });

  describe("when the system clock is set backwards", () => {
    const MINUTE = 60_000;
    const stale = WAITANGI.replace("This Act shall bind the Crown.", "This Act binds the Crown.");
    /** A record and section 2 are fetched at 4:10 pm; then the clock is put back to 4:09 pm. */
    async function setBack() {
      const clock = testClock(T0);
      const documents = { [V2014]: stale };
      const made = cachedDeps([versionRecord(V2014), versionRecord(V2014)], clock.now, documents);
      await getProvisionText.run(section("2"), made.deps, signal);
      // PCO corrects the version; the clock is corrected back two minutes; a minute passes.
      documents[V2014] = WAITANGI;
      clock.at(T0 - 2 * MINUTE + MINUTE);
      return made;
    }

    it("a refresh still asks PCO again for what was stored before the call", async () => {
      const { deps: d, fake, downloads } = await setBack();
      const out = await getProvisionText.run(section("2", { refresh: true }), d, signal);
      expect(out.text).toContain("This Act shall bind the Crown.");
      expect(out.notes.join(" ")).not.toContain("cache");
      expect([fake.calls.length, downloads()]).toEqual([2, 2]);
    });

    it("a get_legislation refresh does too", async () => {
      const { deps: d, fake } = await setBack();
      const out = await getLegislation.run({ version_id: V2014, refresh: true }, d, signal);
      expect(out.version_id).toBe(V2014);
      expect(out.notes.join(" ")).not.toContain("cache");
      expect(fake.calls).toHaveLength(2);
      // Without refresh the copy just fetched is used, and the note says it is a kept copy.
      const plain = await getLegislation.run({ version_id: V2014 }, d, signal);
      expect(plain.notes.join(" ")).toContain("came from this server's cache");
      expect(fake.calls).toHaveLength(2);
    });

    it("an ordinary call still says that its copies came from the cache", async () => {
      const { deps: d, fake, downloads } = await setBack();
      const out = await getProvisionText.run(section("2"), d, signal);
      expect(out.text).toContain("This Act binds the Crown.");
      // The time shown is the clock's reading when the copy was stored; the age cannot be
      // negative, so it reads as under a minute.
      expect(out.notes.at(-1)).toBe(
        cacheNote("18 December 2026 at 4:10 pm", "less than a minute ago"),
      );
      expect([fake.calls.length, downloads()]).toEqual([1, 1]);
    });

    it("a step back during a call does not make what the call fetched look cached", async () => {
      const clock = testClock(T0);
      const { deps, fake, downloads } = cachedDeps([versionRecord(V2014)], clock.now, {
        [V2014]: WAITANGI,
      });
      // The record is fetched at 4:10 pm; the clock goes back before the text is rendered.
      const d: ToolDeps = {
        ...deps,
        xml: (...args) => {
          clock.at(T0 - 2 * MINUTE);
          return deps.xml(...args);
        },
      };
      const out = await getProvisionText.run(section("2"), d, signal);
      expect(out.notes.join(" ")).not.toContain("cache");
      expect([fake.calls.length, downloads()]).toEqual([1, 1]);
    });
  });

  it("a refresh reuses a rendering that another call stored after the refresh started", async () => {
    const clock = testClock(T0);
    const {
      deps: d,
      fake,
      downloads,
    } = cachedDeps([json(versionsPage(WORK, ["2014-01-01"]))], clock.now, { [V2014]: WAITANGI });
    // The refresh asks for the version record. Before the API answers, another call (which
    // finds the version through the version list) renders and stores the same section.
    vi.mocked(fake.fn).mockImplementationOnce(async () => {
      await getProvisionText.run({ work_id: WORK, section: "2" }, d, signal);
      return versionRecord(V2014)();
    });
    const refreshed = await getProvisionText.run(section("2", { refresh: true }), d, signal);
    expect(refreshed.text).toContain("This Act shall bind the Crown.");
    // That rendering is newer than the refresh call, so it is used, and is not a cached part.
    expect(refreshed.notes.join(" ")).not.toContain("cache");
    expect(downloads()).toBe(1);
  });

  it.each([
    ["is not found (404)", xmlErrors.notFound(V2014, "https://example.test/"), 3],
    ["is unavailable (503)", xmlErrors.unavailable(503), 2],
  ])(
    "a refresh whose XML download %s: the kept rendering is dropped only for a 404",
    async (_name, failure, downloadsAfter) => {
      const clock = testClock(T0);
      const { deps: d, downloads } = cachedDeps(
        Array.from({ length: 2 }, () => versionRecord(V2014)),
        clock.now,
        {
          [V2014]: WAITANGI,
        },
      );
      await getProvisionText.run(section("2"), d, signal);
      expect(downloads()).toBe(1);
      const failing: ToolDeps = {
        ...d,
        xml: (...args) => {
          void d.xml(...args); // counted as a download
          return { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(failure) }) };
        },
      };
      await expect(
        getProvisionText.run(section("2", { refresh: true }), failing, signal),
      ).rejects.toBe(failure);
      expect(downloads()).toBe(2);
      // After a 404 the next ordinary call reads the XML again; after another failure it is
      // served the kept rendering.
      const after = await getProvisionText.run(section("2"), d, signal);
      expect(after.text).toContain("This Act shall bind the Crown.");
      expect(downloads()).toBe(downloadsAfter);
    },
  );

  it("tells the reader how to notice that two pages came from different readings", () => {
    expect(SAME_TOTAL_HINT).toBe(
      "total_chars is the same on every page of one reading: if it changes between pages, the text has changed, so start again from offset 0.",
    );
    expect(getProvisionText.description).toContain(
      `so all pages come from one version and provision. For the meaning of a defined term, use get_definition instead of reading a definitions section. ${SAME_TOTAL_HINT}`,
    );
    expect(getProvisionText.outputSchema.shape.continue_with.description).toContain(
      `Null at the end. ${SAME_TOTAL_HINT}`,
    );
    expect(getProvisionText.outputSchema.shape.total_chars.description).toBe(
      "Length of the whole provision text, in characters. The same on every page of one reading.",
    );
  });

  it("says a refreshed later page comes from a fresh copy, which may not match the earlier page", async () => {
    const LONG = WAITANGI.replace("Observance of Waitangi Day", `Observance ${"x".repeat(3000)}`);
    const FRESH_PAGE =
      "This page was read from a fresh copy of the provision (refresh: true), which may not be the copy the earlier page came from. If total_chars differs from the earlier page, the text has changed: start again from offset 0.";
    const clock = testClock(T0);
    const documents = { [V2014]: LONG };
    const { deps: d, downloads } = cachedDeps(
      Array.from({ length: 2 }, () => versionRecord(V2014)),
      clock.now,
      documents,
    );
    const page = (more: object) => section("4", { max_chars: 1000, ...more });
    // A refreshed first page has nothing earlier to disagree with.
    const first = await getProvisionText.run(page({ refresh: true }), d, signal);
    expect(first.notes.join(" ")).not.toContain("fresh copy");
    // Nor does a later page that was not refreshed: it is cut from the same kept copy.
    clock.at(T0 + HOUR);
    const kept = await getProvisionText.run(page({ offset: 1000 }), d, signal);
    expect(kept.notes).not.toContain(FRESH_PAGE);
    expect(kept.total_chars).toBe(first.total_chars);
    expect(downloads()).toBe(1);

    // PCO corrects the version in place; a later page is then asked for with refresh.
    documents[V2014] = LONG.replace("x".repeat(3000), "x".repeat(2000));
    const later = await getProvisionText.run(page({ offset: 1000, refresh: true }), d, signal);
    expect(getProvisionText.outputSchema.parse(later)).toEqual(later);
    expect(later.notes).toContain(FRESH_PAGE);
    expect(later.notes.join(" ")).not.toContain("server's cache");
    expect(later.total_chars).toBe(first.total_chars - 1000);
    expect(downloads()).toBe(2);
    // The note is about the refresh, so refresh: false at a later offset does not carry it.
    const plain = await getProvisionText.run(page({ offset: 1000, refresh: false }), d, signal);
    expect(plain.notes).not.toContain(FRESH_PAGE);
  });

  describe("compare_versions", () => {
    const page = () => json(versionsPage(WORK, ["2014-01-01", "2007-09-18"]));
    const documents = { [V2007]: changed, [V2014]: WAITANGI };
    const byDate = {
      work_id: WORK,
      section: "2",
      from_as_at: "2008-01-01",
      to_as_at: "2020-01-01",
    };
    const byId = { work_id: WORK, section: "2", from_version_id: V2007, to_version_id: V2014 };

    it("both sides by date on a cold cache: one list request, and no cache note", async () => {
      const clock = testClock(T0);
      const { deps: d, fake, downloads } = cachedDeps([page()], clock.now, documents);
      const out = await compareVersions.run(byDate, d, signal);
      expect([out.from.version_id, out.to.version_id]).toEqual([V2007, V2014]);
      // The "to" side read back the page the "from" side had just fetched: that page was
      // fetched during this call, so it is not a cached part of the result.
      expect(out.notes.join(" ")).not.toContain("cache");
      expect([fake.calls.length, downloads()]).toEqual([1, 2]);
    });

    it.each([
      ["forwards", 1000, false],
      ["forwards, with refresh", 1000, true],
      ["backwards", -120_000, false],
      ["backwards, with refresh", -120_000, true],
    ])("the same when the clock moves %s between the two sides", async (_name, step, refresh) => {
      // The clock moves before the "to" side starts. Whatever it then says, the page the
      // "from" side fetched was fetched during this call: it is used, and is not cached.
      let time = T0;
      const { deps, fake } = cachedDeps([page()], () => time, documents);
      const d = {
        ...deps,
        today: () => {
          time += step;
          return "2026-11-02";
        },
      };
      const out = await compareVersions.run(
        { work_id: WORK, section: "2", from_as_at: "2008-01-01", refresh },
        d,
        signal,
      );
      expect(out.to.version_id).toBe(V2014);
      expect(out.notes.join(" ")).not.toContain("cache");
      expect(fake.calls).toHaveLength(1);
    });

    it("both sides by date with refresh: each list page is asked for once per call", async () => {
      const clock = testClock(T0);
      const { deps: d, fake } = cachedDeps([page(), page(), page()], clock.now, documents);
      // On a cold cache a refresh costs what an ordinary call costs.
      const cold = await compareVersions.run({ ...byDate, refresh: true }, d, signal);
      expect(cold.notes.join(" ")).not.toContain("cache");
      expect(fake.calls).toHaveLength(1);

      // On a warm cache it asks PCO again, once: the "to" side uses what "from" just fetched.
      clock.at(T0 + 5 * HOUR);
      const warm = await compareVersions.run({ ...byDate, refresh: true }, d, signal);
      expect(warm.notes.join(" ")).not.toContain("cache");
      expect(fake.calls).toHaveLength(2);

      // Without refresh the copy from 9:10 pm is used, and the note says so.
      clock.at(T0 + 6 * HOUR);
      const cached = await compareVersions.run(byDate, d, signal);
      expect(compareVersions.outputSchema.parse(cached)).toEqual(cached);
      expect(cached.diff).toBe(cold.diff);
      expect(cached.notes.at(-1)).toBe(
        cacheNote("18 December 2026 at 9:10 pm", "about 1 hour ago"),
      );
      expect(cached.notes.filter((note) => note.includes("cache"))).toHaveLength(1);
      expect(fake.calls).toHaveLength(2);
    });

    it.each([
      ["from", V2007, V2014],
      ["to", V2014, V2007],
    ])(
      "a warm cache whose sides were fetched at different times: the note gives the older, here the %s side",
      async (_side, older, newer) => {
        const clock = testClock(T0);
        const {
          deps: d,
          fake,
          downloads,
        } = cachedDeps(
          [versionRecord(older), versionRecord(newer), versionRecord(V2007), versionRecord(V2014)],
          clock.now,
          documents,
        );
        // 4:10 pm: one side's record is fetched. 6:10 pm: the other's.
        await d.client.getVersion(older);
        clock.at(T0 + 2 * HOUR);
        await d.client.getVersion(newer);

        clock.at(T0 + 5 * HOUR);
        const out = await compareVersions.run(byId, d, signal);
        expect(out.notes.at(-1)).toBe(
          cacheNote("18 December 2026 at 4:10 pm", "about 5 hours ago"),
        );
        expect(out.notes.filter((note) => note.includes("cache"))).toHaveLength(1);
        // The lookups came from the cache; the XML of each side is always read again.
        expect([fake.calls.length, downloads()]).toEqual([2, 2]);

        // A refresh asks for both records again, and then nothing is a cached part.
        const refreshed = await compareVersions.run({ ...byId, refresh: true }, d, signal);
        expect(refreshed.notes.join(" ")).not.toContain("cache");
        expect(fake.calls).toHaveLength(4);
      },
    );

    it("one side by date and the other by version_id, either way round, with refresh", async () => {
      const clock = testClock(T0);
      const { deps: d, fake } = cachedDeps(
        [page(), versionRecord(V2014), page(), versionRecord(V2014), versionRecord(V2007), page()],
        clock.now,
        documents,
      );
      const mixed = { work_id: WORK, section: "2", from_as_at: "2008-01-01", to_version_id: V2014 };
      await compareVersions.run(mixed, d, signal);
      expect(fake.calls).toHaveLength(2);
      clock.at(T0 + HOUR);
      const refreshed = await compareVersions.run({ ...mixed, refresh: true }, d, signal);
      expect(refreshed.notes.join(" ")).not.toContain("cache");
      expect(fake.calls).toHaveLength(4);

      clock.at(T0 + 2 * HOUR);
      const other = { work_id: WORK, section: "2", from_version_id: V2007, to_as_at: "2020-01-01" };
      const again = await compareVersions.run({ ...other, refresh: true }, d, signal);
      expect(again.notes.join(" ")).not.toContain("cache");
      expect(fake.calls).toHaveLength(6);
    });
  });

  it("get_table_of_contents: notes a cached lookup, and refresh asks again", async () => {
    const clock = testClock(T0);
    const {
      deps: d,
      fake,
      downloads,
    } = cachedDeps([versionRecord(V2014), versionRecord(V2014)], clock.now, { [V2014]: WAITANGI });
    const live = await getTableOfContents.run({ version_id: V2014 }, d, signal);
    expect(live.notes).toEqual([]);

    clock.at(T0 + 20 * HOUR);
    const cached = await getTableOfContents.run({ version_id: V2014 }, d, signal);
    expect(getTableOfContents.outputSchema.parse(cached)).toEqual(cached);
    expect(cached.notes).toEqual([cacheNote("18 December 2026 at 4:10 pm", "about 20 hours ago")]);
    expect([fake.calls.length, downloads()]).toEqual([1, 2]);

    const refreshed = await getTableOfContents.run({ version_id: V2014, refresh: true }, d, signal);
    expect(refreshed.notes).toEqual([]);
    expect([fake.calls.length, downloads()]).toEqual([2, 3]);

    // By date: the list page is fetched during the call, so it is not a cached part.
    const live2 = cachedDeps([json(versionsPage(WORK, ["2014-01-01"]))], clock.now, {
      [V2014]: WAITANGI,
    });
    const byDate = await getTableOfContents.run({ work_id: WORK }, live2.deps, signal);
    expect(byDate.notes.join(" ")).not.toContain("cache");
  });
});
