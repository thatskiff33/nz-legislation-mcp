// DLM and LMS IDs (issue #117): returned by the text tools, and accepted in place of labels.
import { describe, expect, it } from "vitest";
import { compareVersions } from "../../src/tools/compare-versions.js";
import { createTextCache, getProvisionText } from "../../src/tools/get-provision-text.js";
import { getTableOfContents } from "../../src/tools/get-table-of-contents.js";
import { provisionIdOf, provisionLinks, ToolInputError } from "../../src/tools/shared.js";
import {
  BOTH_SELECTORS,
  describeProvision,
  NO_SELECTOR,
  selectorOf,
} from "../../src/tools/text-common.js";
import { json } from "../api/fake-fetch.js";
import { loadXml } from "../text/xml.js";
import { cachedDeps, deps, signal, testClock } from "./harness.js";
import type { Step } from "../api/fake-fetch.js";

// A real Act, whose XML carries real DLM IDs.
const WAITANGI_WORK = "act_public_1976_33";
const V2014 = `${WAITANGI_WORK}_en_2014-01-01`;
const WAITANGI = loadXml("waitangi-day-act-1976.xml");
const SITE = "https://www.legislation.govt.nz";

// An invented Act at two dates (see the comment at the top of each fixture).
const WORK = "act_public_2098_1";
const EARLIER = `${WORK}_en_2098-01-01`;
const LATER = `${WORK}_en_2099-01-01`;
const EARLIER_XML = loadXml("provision-ids-act-2098-earlier.xml");
const LATER_XML = loadXml("provision-ids-act-2098-later.xml");
const DOCS = { [EARLIER]: EARLIER_XML, [LATER]: LATER_XML };

const record = (id: string, work = WORK) =>
  json({ work_id: work, version_id: id, title: "Provision IDs Act 2098", formats: [] });

/** cachedDeps, with the text cache in hand so that a test can count what it keeps. */
function keepingDeps(steps: Step[], now: () => number, documents: Record<string, string>) {
  const made = cachedDeps(steps, now, documents);
  const cache = createTextCache(now);
  return { deps: { ...made.deps, textCache: cache }, downloads: made.downloads, cache };
}

const FORMAT_ERROR =
  "provision_id must be DLM or LMS (capital letters) followed by 1 to 12 digits, e.g. DLM1512304.";

/** The message for an ID that one version does not have. */
const notFoundIn = (id: string, versionId: string): string =>
  `No section, clause, schedule, part or subpart with the ID ${id} was found in ${versionId}. The ID may belong to other legislation, or to a provision that this version does not have. Cross-headings, definitions and the document itself have IDs too, but cannot be read on their own. Use get_table_of_contents to see the IDs in a version.`;

describe("provision IDs in output", () => {
  it("lists each contents entry's ID, and no links", async () => {
    const { deps: d } = deps([record(EARLIER)], "x", DOCS);
    const out = await getTableOfContents.run({ version_id: EARLIER }, d, signal);
    expect(getTableOfContents.outputSchema.parse(out)).toEqual(out);
    expect(out.entries.map((e) => `${e.kind} ${e.label}: ${String(e.provision_id)}`)).toEqual([
      "part 1: DLM9000001",
      "crosshead : DLM9000002",
      "section 1: DLM9000003",
      "section 2: DLM9000004",
      "part 2: DLM9000010",
      "subpart 1: DLM9000011",
      "section 5: DLM9000012",
      "section 6: DLM9000013",
      // No id attribute in the XML.
      "section 7: null",
      "section 8: DLM9000015",
      "section 9: null",
      "schedule 1: DLM9000020",
      "part 1: DLM9000021",
      "section 1: DLM9000022",
      "part 2: DLM9000023",
      "section 1: DLM9000024",
    ]);
    // An entry carries the ID only: the two links are not repeated on up to 500 entries.
    for (const entry of out.entries) {
      expect(Object.keys(entry)).toContain("provision_id");
      expect(Object.keys(entry)).not.toContain("latest_url");
      expect(Object.keys(entry)).not.toContain("provision_permalink");
    }
  });

  it("does not return an id attribute that is not a DLM or LMS ID", async () => {
    // The hand-written fixture's ids are "P1", "PT1", "S1": not in the ID format.
    const id = "act_public_2099_9_en_2099-01-01";
    const { deps: d } = deps(
      [record(id, "act_public_2099_9"), record(id, "act_public_2099_9")],
      "x",
      {
        [id]: loadXml("synthetic-structures.xml"),
      },
    );
    const contents = await getTableOfContents.run({ version_id: id }, d, signal);
    expect(contents.entries.length).toBeGreaterThan(3);
    expect(contents.entries.every((e) => e.provision_id === null)).toBe(true);
    const text = await getProvisionText.run({ version_id: id, section: "1" }, d, signal);
    expect(text.provision).toMatchObject({
      label: "1",
      provision_id: null,
      provision_permalink: null,
      latest_url: null,
    });
  });

  it("gives a provision's ID, its dated deep link and its latest link", async () => {
    const { deps: d } = deps([record(V2014, WAITANGI_WORK)], "x", { [V2014]: WAITANGI });
    const out = await getProvisionText.run({ version_id: V2014, section: "4" }, d, signal);
    expect(getProvisionText.outputSchema.parse(out)).toEqual(out);
    expect(out.permalink).toBe(`${SITE}/act/public/1976/33/en/2014-01-01/`);
    expect(out.provision).toEqual({
      kind: "section",
      label: "4",
      heading: "Observance of Waitangi Day",
      schedule: null,
      repealed: false,
      within: [],
      provision_id: "DLM439056",
      // The version's permalink, then # and the ID.
      provision_permalink: `${SITE}/act/public/1976/33/en/2014-01-01/#DLM439056`,
      // Not tied to the version that was read.
      latest_url: `${SITE}/act/public/1976/33/en/latest/DLM439056`,
    });
  });

  it("gives no links for a provision that has no ID", async () => {
    const { deps: d } = deps([record(EARLIER)], "x", DOCS);
    const out = await getProvisionText.run({ version_id: EARLIER, section: "7" }, d, signal);
    expect(out.permalink).not.toBeNull();
    expect(out.provision).toMatchObject({
      label: "7",
      provision_id: null,
      provision_permalink: null,
      latest_url: null,
    });
  });

  it("gives the ID but no links for an agency-published record, as for the permalink", async () => {
    const id = "secondary-legislation_agency-drafted_2026_~346217_en_2026-10-20";
    const work = "secondary-legislation_agency-drafted_2026_~346217";
    const { deps: d } = deps([record(id, work)], "x", { [id]: WAITANGI });
    const out = await getProvisionText.run({ version_id: id, section: "4" }, d, signal);
    expect(out.permalink).toBeNull();
    expect(out.provision).toMatchObject({
      provision_id: "DLM439056",
      provision_permalink: null,
      latest_url: null,
    });
  });

  it("builds links only from identifiers that parse", () => {
    expect(provisionLinks(V2014, "DLM439056")).toEqual({
      provision_id: "DLM439056",
      provision_permalink: `${SITE}/act/public/1976/33/en/2014-01-01/#DLM439056`,
      latest_url: `${SITE}/act/public/1976/33/en/latest/DLM439056`,
    });
    // A version_id that does not parse gives no link (the API's identifiers are checked again).
    expect(provisionLinks("nonsense", "DLM439056")).toEqual({
      provision_id: "DLM439056",
      provision_permalink: null,
      latest_url: null,
    });
    const none = { provision_id: null, provision_permalink: null, latest_url: null };
    expect(provisionLinks(V2014, null)).toEqual(none);
    // Whatever an id attribute holds, only an ID in the format is returned or put in a URL.
    for (const hostile of ["P1", "dlm439056", "DLM1/../../x", "DLM1#x", "DLM1\u0000", ""]) {
      expect(provisionIdOf(hostile)).toBeNull();
      expect(provisionLinks(V2014, hostile)).toEqual(none);
    }
  });

  it("names each duplicate's ID when a label appears more than once", async () => {
    const { deps: d } = deps([record(EARLIER)], "x", DOCS);
    const out = await getProvisionText.run(
      { version_id: EARLIER, section: "1", schedule: "1" },
      d,
      signal,
    );
    expect(out.notes).toContain(
      "This label appears 2 times (in Part 1, provision_id DLM9000022; in Part 2, provision_id DLM9000024). Used the one in Part 1, provision_id DLM9000022. Pass part (and subpart) to choose another.",
    );
  });
});

describe("provision_id as input", () => {
  it.each([
    [getProvisionText.inputSchema, { version_id: EARLIER }],
    [
      compareVersions.inputSchema,
      { work_id: WORK, from_version_id: EARLIER, to_version_id: LATER },
    ],
  ])("is accepted on its own, trimmed, by both tools", (schema, rest) => {
    const parsed = schema.safeParse({ ...rest, provision_id: " DLM9000012 " });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toMatchObject({ provision_id: "DLM9000012" });
    expect(schema.safeParse({ ...rest, provision_id: "LMS268923" }).success).toBe(true);
  });

  it.each([
    "dlm9000012",
    "DLM",
    "DLM1234567890123",
    "9000012",
    "DLM9000012/../x",
    "DLM9000012#frag",
    "<script>",
    "",
  ])("refuses %j with the format, not the input", (bad) => {
    const text = getProvisionText.inputSchema.safeParse({ version_id: EARLIER, provision_id: bad });
    const compare = compareVersions.inputSchema.safeParse({
      work_id: WORK,
      from_version_id: EARLIER,
      provision_id: bad,
    });
    for (const r of [text, compare]) {
      expect(r.success).toBe(false);
      // The one fixed message: nothing of the input is repeated.
      expect(r.error?.issues.map((issue) => issue.message)).toEqual([FORMAT_ERROR]);
    }
  });

  it.each([{ section: "5" }, { schedule: "1" }, { schedule: "" }, { part: "2" }, { subpart: "1" }])(
    "refuses an ID together with %j",
    (label) => {
      const text = getProvisionText.inputSchema.safeParse({
        version_id: EARLIER,
        provision_id: "DLM9000012",
        ...label,
      });
      expect(text.error?.issues.map((issue) => issue.message)).toEqual([BOTH_SELECTORS]);
      const compare = compareVersions.inputSchema.safeParse({
        work_id: WORK,
        from_version_id: EARLIER,
        provision_id: "DLM9000012",
        ...label,
      });
      expect(compare.error?.issues.map((issue) => issue.message)).toEqual([BOTH_SELECTORS]);
    },
  );

  it("words the two selector errors plainly", () => {
    expect(BOTH_SELECTORS).toBe(
      "Give either provision_id, or section and schedule (with part and subpart), not both: an ID already picks one provision.",
    );
    expect(NO_SELECTOR).toBe("Provide section, schedule (or both), or provision_id.");
  });

  it("is parsed again by the tools, before any request, for a caller that skipped the schema", async () => {
    for (const bad of ["dlm439056", "DLM439056/../x", "nonsense"]) {
      const text = deps([], "x", { [V2014]: WAITANGI });
      const textError = await getProvisionText
        .run({ version_id: V2014, provision_id: bad }, text.deps, signal)
        .catch((e: unknown) => e);
      expect(textError).toBeInstanceOf(ToolInputError);
      expect((textError as Error).message).toBe(FORMAT_ERROR);
      expect(text.fake.calls).toHaveLength(0);

      const compare = deps([], "x", DOCS);
      const compareError = await compareVersions
        .run(
          { work_id: WORK, from_version_id: EARLIER, to_version_id: LATER, provision_id: bad },
          compare.deps,
          signal,
        )
        .catch((e: unknown) => e);
      expect(compareError).toBeInstanceOf(ToolInputError);
      expect((compareError as Error).message).toBe(FORMAT_ERROR);
      expect(compare.fake.calls).toHaveLength(0);
    }
  });

  it("uses the ID alone when a caller that skipped the schema gives labels too", () => {
    expect(selectorOf({ provision_id: "DLM1", section: "5", part: "2" })).toEqual({
      target: { id: "DLM1" },
      id: "DLM1",
    });
    expect(selectorOf({ section: "5", part: "2" })).toEqual({
      target: { section: "5", schedule: undefined, part: "2", subpart: undefined },
      id: undefined,
    });
  });
});

describe("get_provision_text by ID", () => {
  it("reads a section by its ID, as its label would", async () => {
    const { deps: d } = deps([record(V2014, WAITANGI_WORK), record(V2014, WAITANGI_WORK)], "x", {
      [V2014]: WAITANGI,
    });
    const byId = await getProvisionText.run(
      { version_id: V2014, provision_id: "DLM439056" },
      d,
      signal,
    );
    const byLabel = await getProvisionText.run({ version_id: V2014, section: "4" }, d, signal);
    expect(getProvisionText.outputSchema.parse(byId)).toEqual(byId);
    expect(byId.provision).toEqual(byLabel.provision);
    expect(byId.text).toBe(byLabel.text);
    expect(byId.notes).toEqual(byLabel.notes);
  });

  it("picks one schedule clause where the label repeats, with no duplicates note", async () => {
    const { deps: d } = deps([record(EARLIER)], "x", DOCS);
    const out = await getProvisionText.run(
      { version_id: EARLIER, provision_id: "DLM9000024" },
      d,
      signal,
    );
    expect(out.provision).toMatchObject({
      kind: "section",
      label: "1",
      heading: "Notice form",
      schedule: "1",
      within: ["Part 2"],
      provision_id: "DLM9000024",
    });
    expect(out.text).toBe("1 Notice form\nA notice must be dated.");
    expect(out.notes.join(" ")).not.toContain("This label appears");
  });

  it("reads a whole part, a whole subpart and a whole schedule", async () => {
    const { deps: d } = deps([record(EARLIER), record(EARLIER), record(EARLIER)], "x", DOCS);
    const part = await getProvisionText.run(
      { version_id: EARLIER, provision_id: "DLM9000010" },
      d,
      signal,
    );
    expect(getProvisionText.outputSchema.parse(part)).toEqual(part);
    expect(part.provision).toMatchObject({
      kind: "part",
      label: "2",
      heading: "Rules",
      within: [],
    });
    expect(part.text.split("\n").slice(0, 4)).toEqual([
      "Part 2 Rules",
      "Subpart 1 Main rules",
      "5 Main rule",
      "A person must keep records for 5 years.",
    ]);
    expect(part.text).not.toContain("Commencement");

    const subpart = await getProvisionText.run(
      { version_id: EARLIER, provision_id: "DLM9000011" },
      d,
      signal,
    );
    expect(subpart.provision).toMatchObject({ kind: "subpart", label: "1", within: ["Part 2"] });
    expect(subpart.text.startsWith("Subpart 1 Main rules\n5 Main rule\n")).toBe(true);

    const schedule = await getProvisionText.run(
      { version_id: EARLIER, provision_id: "DLM9000020" },
      d,
      signal,
    );
    expect(schedule.provision).toMatchObject({ kind: "schedule", label: "1", heading: "Forms" });
    expect(schedule.text.startsWith("1 Forms\nPart 1 Applications\n1 Application form\n")).toBe(
      true,
    );
  });

  it("explains an ID the version does not have, and keeps nothing", async () => {
    const clock = testClock(1000);
    const { deps: d, downloads, cache } = keepingDeps([record(EARLIER)], clock.now, DOCS);
    for (const id of [
      // Another Act's ID; an ID only the later version has; a cross-heading; the document itself.
      "DLM1512304",
      "LMS9000116",
      "DLM9000002",
      "DLM9000000",
    ]) {
      const error = await getProvisionText
        .run({ version_id: EARLIER, provision_id: id }, d, signal)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ToolInputError);
      expect((error as Error).message).toBe(notFoundIn(id, EARLIER));
    }
    // A read that found nothing is not kept, so each one read the document.
    expect(downloads()).toBe(4);
    expect(cache.size).toBe(0);
  });

  it("pages by ID: continue_with carries the ID alone, and the next page reuses the rendering", async () => {
    const long = WAITANGI.replace("Observance of Waitangi Day", `Observance ${"x".repeat(2200)}`);
    const clock = testClock(1000);
    const { deps: d, downloads } = cachedDeps([record(V2014, WAITANGI_WORK)], clock.now, {
      [V2014]: long,
    });
    const first = await getProvisionText.run(
      { version_id: V2014, provision_id: "DLM439056", max_chars: 1000 },
      d,
      signal,
    );
    expect(first.continue_with).toEqual({
      version_id: V2014,
      offset: 1000,
      max_chars: 1000,
      provision_id: "DLM439056",
    });
    // The arguments pass back as valid input, and name the same provision.
    const next = getProvisionText.inputSchema.parse(first.continue_with);
    const second = await getProvisionText.run(next, d, signal);
    expect(second.offset).toBe(1000);
    expect(second.total_chars).toBe(first.total_chars);
    expect(second.provision.provision_id).toBe("DLM439056");
    expect(second.continue_with).toEqual({
      version_id: V2014,
      offset: 2000,
      max_chars: 1000,
      provision_id: "DLM439056",
    });
    const third = await getProvisionText.run(
      getProvisionText.inputSchema.parse(second.continue_with),
      d,
      signal,
    );
    expect(third.continue_with).toBeNull();
    // The three pages are the whole text, read from one download.
    const whole = await getProvisionText.run(
      { version_id: V2014, section: "4", max_chars: 50_000 },
      d,
      signal,
    );
    expect(first.text + second.text + third.text).toBe(whole.text);
    expect(downloads()).toBe(2);
  });

  it("carries include_history with the ID in continue_with", async () => {
    const long = WAITANGI.replace("Observance of Waitangi Day", `Observance ${"x".repeat(2200)}`);
    const { deps: d } = deps([record(V2014, WAITANGI_WORK)], "x", { [V2014]: long });
    const out = await getProvisionText.run(
      { version_id: V2014, provision_id: "DLM439056", max_chars: 1000, include_history: true },
      d,
      signal,
    );
    expect(out.continue_with).toEqual({
      version_id: V2014,
      offset: 1000,
      max_chars: 1000,
      provision_id: "DLM439056",
      include_history: true,
    });
  });

  it("notes a page chosen by date, as for a label", async () => {
    const long = WAITANGI.replace("Observance of Waitangi Day", `Observance ${"x".repeat(2200)}`);
    const page = {
      page: 1,
      per_page: 100,
      total: 1,
      results: [{ work_id: WAITANGI_WORK, version_id: V2014, title: "T", formats: [] }],
    };
    const { deps: d } = deps([json(page)], "2026-11-02", { [V2014]: long });
    const out = await getProvisionText.run(
      { work_id: WAITANGI_WORK, provision_id: "DLM439056", max_chars: 1000, offset: 1000 },
      d,
      signal,
    );
    expect(out.notes.join(" ")).toContain(`continue with version_id ${V2014}`);
    expect(out.continue_with).toMatchObject({ version_id: V2014, provision_id: "DLM439056" });
  });

  describe("the text cache", () => {
    const T0 = Date.parse("2026-12-18T03:10:00Z"); // 18 December 2026 at 4:10 pm NZDT
    const HOUR = 60 * 60_000;
    const byId = (id: string, more: object = {}) => ({
      version_id: EARLIER,
      provision_id: id,
      ...more,
    });

    it("keeps each ID's rendering apart, and never serves one provision for another", async () => {
      const clock = testClock(T0);
      const { deps: d, downloads } = cachedDeps([record(EARLIER)], clock.now, DOCS);
      // The two clauses share the label "1" and the schedule: only their IDs tell them apart.
      const first = await getProvisionText.run(byId("DLM9000022"), d, signal);
      const second = await getProvisionText.run(byId("DLM9000024"), d, signal);
      expect(first.text).toBe("1 Application form\nAn application must be in writing.");
      expect(second.text).toBe("1 Notice form\nA notice must be dated.");
      expect(downloads()).toBe(2);
      // Both again, from the cache, each still its own provision.
      clock.at(T0 + HOUR);
      const firstAgain = await getProvisionText.run(byId("DLM9000022"), d, signal);
      const secondAgain = await getProvisionText.run(byId("DLM9000024"), d, signal);
      expect(firstAgain.text).toBe(first.text);
      expect(firstAgain.provision.provision_id).toBe("DLM9000022");
      expect(secondAgain.text).toBe(second.text);
      expect(secondAgain.provision.provision_id).toBe("DLM9000024");
      expect(downloads()).toBe(2);
      expect(firstAgain.notes.at(-1)).toBe(
        "Some or all of this result came from this server's cache. The oldest part was fetched from PCO on 18 December 2026 at 4:10 pm NZDT (about 1 hour ago). To ask PCO again, repeat the call with refresh: true.",
      );
    });

    it("keeps a rendering chosen by ID apart from the same provision chosen by label", async () => {
      const clock = testClock(T0);
      const { deps: d, downloads } = cachedDeps([record(EARLIER)], clock.now, DOCS);
      const chosenById = await getProvisionText.run(byId("DLM9000012"), d, signal);
      const chosenByLabel = await getProvisionText.run(
        { version_id: EARLIER, section: "5" },
        d,
        signal,
      );
      expect(chosenByLabel.text).toBe(chosenById.text);
      expect(downloads()).toBe(2);
      await getProvisionText.run(byId("DLM9000012"), d, signal);
      await getProvisionText.run({ version_id: EARLIER, section: "5" }, d, signal);
      expect(downloads()).toBe(2);
      // The same ID in another version is another rendering.
      const { deps: both, downloads: bothDownloads } = cachedDeps(
        [record(EARLIER), record(LATER)],
        clock.now,
        DOCS,
      );
      const earlier = await getProvisionText.run(byId("DLM9000012"), both, signal);
      const later = await getProvisionText.run(
        { version_id: LATER, provision_id: "DLM9000012" },
        both,
        signal,
      );
      expect(earlier.provision.label).toBe("5");
      expect(later.provision.label).toBe("5A");
      expect(later.text).toContain("7 years");
      expect(bothDownloads()).toBe(2);
    });

    it("refresh by ID reads the text again and keeps the new copy", async () => {
      const clock = testClock(T0);
      const documents: Record<string, string> = { ...DOCS };
      const { deps: d, downloads } = cachedDeps(
        [record(EARLIER), record(EARLIER)],
        clock.now,
        documents,
      );
      const first = await getProvisionText.run(byId("DLM9000012"), d, signal);
      expect(first.text).toContain("5 years");
      // PCO corrects the version in place. The kept rendering does not show it.
      documents[EARLIER] = EARLIER_XML.replace("for 5 years", "for 6 years");
      clock.at(T0 + HOUR);
      const kept = await getProvisionText.run(byId("DLM9000012"), d, signal);
      expect(kept.text).toBe(first.text);
      expect(kept.notes.join(" ")).toContain("came from this server's cache");
      expect(downloads()).toBe(1);

      const refreshed = await getProvisionText.run(
        byId("DLM9000012", { refresh: true }),
        d,
        signal,
      );
      expect(refreshed.text).toContain("6 years");
      expect(refreshed.notes.join(" ")).not.toContain("cache");
      expect(downloads()).toBe(2);
      const after = await getProvisionText.run(byId("DLM9000012"), d, signal);
      expect(after.text).toBe(refreshed.text);
      expect(downloads()).toBe(2);
    });

    it("a refresh that no longer finds the ID drops the kept rendering", async () => {
      const clock = testClock(T0);
      const documents: Record<string, string> = { ...DOCS };
      const { deps: d, cache } = keepingDeps(
        [record(EARLIER), record(EARLIER)],
        clock.now,
        documents,
      );
      await getProvisionText.run(byId("DLM9000015"), d, signal);
      expect(cache.size).toBe(1);
      documents[EARLIER] = LATER_XML;
      await expect(
        getProvisionText.run(byId("DLM9000015", { refresh: true }), d, signal),
      ).rejects.toThrow(notFoundIn("DLM9000015", EARLIER));
      expect(cache.size).toBe(0);
    });
  });

  describe("XML that stopped being readable part-way", () => {
    // One chunk: the element with the ID closes, then the XML breaks further on.
    const broken = (attributes: string): string =>
      `<act><body><prov id="DLM5" ${attributes}><label>5</label><heading>Old</heading></prov>` +
      "<prov><label>6</label><heading>Next</heading><prov.body><<</prov.body></prov></body></act>";
    const id = "act_public_2099_9_en_2099-01-01";
    const warning =
      "The official XML of this version could not be read to the end, so this text may be incomplete. Try again, or check the version on legislation.govt.nz.";

    it("warns, and does not keep the text", async () => {
      const clock = testClock(1000);
      const {
        deps: d,
        downloads,
        cache,
      } = keepingDeps([record(id, "act_public_2099_9")], clock.now, { [id]: broken("") });
      for (let i = 0; i < 2; i += 1) {
        const out = await getProvisionText.run({ version_id: id, provision_id: "DLM5" }, d, signal);
        expect(out.provision).toMatchObject({ label: "5", repealed: false, provision_id: "DLM5" });
        expect(out.notes).toContain(warning);
        // Nothing about a label: one element has the ID.
        expect(out.notes.join(" ")).not.toContain("same label");
      }
      expect(downloads()).toBe(2);
      expect(cache.size).toBe(0);
    });

    it("still calls the element with the ID repealed: no other element can have it", async () => {
      const { deps: d } = deps([record(id, "act_public_2099_9")], "x", {
        [id]: broken('deletion-status="repealed"'),
      });
      const out = await getProvisionText.run({ version_id: id, provision_id: "DLM5" }, d, signal);
      expect(out.provision.repealed).toBe(true);
      expect(out.notes).toContain(
        "This provision has been repealed; only a marker remains in this version.",
      );
      expect(out.notes).toContain(warning);
      expect(out.notes.join(" ")).not.toContain("do not rely on this provision being repealed");
    });
  });
});

describe("compare_versions by ID", () => {
  const compare = (
    args: Record<string, string>,
    from = EARLIER,
    to = LATER,
    documents: Record<string, string> = DOCS,
  ) =>
    compareVersions.run(
      { work_id: WORK, from_version_id: from, to_version_id: to, ...args },
      deps([record(from), record(to)], "x", documents).deps,
      signal,
    );
  const page = (versionId: string): string =>
    `${SITE}/act/public/2098/1/en/${versionId.slice(-10)}/`;

  it("follows a provision across renumbering, and says so", async () => {
    const out = await compare({ provision_id: "DLM9000012" });
    expect(compareVersions.outputSchema.parse(out)).toEqual(out);
    expect(out.notes).toContain(
      "The provision with the ID DLM9000012 was renumbered from section 5 to section 5A between these versions. It is compared as one provision because its ID is the same in both.",
    );
    // Neither repealed nor added: both sides have it.
    expect(out.notes.join(" ")).not.toMatch(/was added|repealed|does not exist|but not in/u);
    expect(out.from).toMatchObject({
      found: true,
      provision_id: "DLM9000012",
      provision_permalink: `${page(EARLIER)}#DLM9000012`,
    });
    expect(out.to).toMatchObject({
      found: true,
      provision_id: "DLM9000012",
      provision_permalink: `${page(LATER)}#DLM9000012`,
    });
    // The provision block describes the later version, and its links point into it.
    expect(out.provision).toMatchObject({
      kind: "section",
      label: "5A",
      provision_id: "DLM9000012",
      provision_permalink: `${page(LATER)}#DLM9000012`,
      latest_url: `${SITE}/act/public/2098/1/en/latest/DLM9000012`,
    });
    expect(out.changed).toBe(true);
    expect(out.diff.split("\n")).toEqual([
      "- 5 Main rule",
      "- A person must keep records for 5 years.",
      "+ 5A Main rule",
      "+ A person must keep records for 7 years.",
    ]);
  });

  it("adds no renumbering note when the label is the same in both versions", async () => {
    // Clause 1 in part 2 of schedule 1: a label that repeats, picked by its ID on both sides.
    const out = await compare({ provision_id: "DLM9000024" });
    expect(out.provision).toMatchObject({ label: "1", schedule: "1", within: ["Part 2"] });
    expect(out.diff.split("\n")).toEqual([
      "  1 Notice form",
      "- A notice must be dated.",
      "+ A notice must be dated and signed.",
    ]);
    expect(out.notes.join(" ")).not.toMatch(/renumbered|labelled differently|This label appears/u);
  });

  it("compares a whole part by ID", async () => {
    const out = await compare({ provision_id: "DLM9000010" });
    expect(out.provision).toMatchObject({ kind: "part", label: "2", heading: "Rules" });
    expect(out.changed).toBe(true);
    expect(out.diff).toContain("- 8 Penalty");
    expect(out.diff).toContain("+ 10 Review");
    expect(out.notes.join(" ")).not.toContain("renumbered");
  });

  it("says plainly when only one version has the ID, without saying why", async () => {
    const gone = await compare({ provision_id: "DLM9000015" });
    expect(gone.notes).toContain(
      `The provision with the ID DLM9000015 is in ${EARLIER} (as section 8) but not in ${LATER}.`,
    );
    expect(gone.from).toMatchObject({ found: true, provision_id: "DLM9000015" });
    expect(gone.to).toEqual({
      work_id: WORK,
      version_id: LATER,
      version_date: "2099-01-01",
      found: false,
      provision_id: null,
      provision_permalink: null,
    });
    // The provision block is the earlier version's, and its dated link points there.
    expect(gone.provision).toMatchObject({
      label: "8",
      provision_permalink: `${page(EARLIER)}#DLM9000015`,
    });
    expect(gone.diff.split("\n").every((line) => line.startsWith("- "))).toBe(true);

    const arrived = await compare({ provision_id: "LMS9000116" });
    expect(arrived.notes).toContain(
      `The provision with the ID LMS9000116 is in ${LATER} (as section 10) but not in ${EARLIER}.`,
    );
    expect(arrived.from).toMatchObject({ found: false, provision_id: null });
    expect(arrived.to).toMatchObject({ found: true, provision_id: "LMS9000116" });
    expect(arrived.provision.provision_permalink).toBe(`${page(LATER)}#LMS9000116`);
    for (const out of [gone, arrived]) {
      expect(out.notes.join(" ")).not.toMatch(/was added|repealed|renumbered|does not exist/u);
    }
  });

  it("explains an ID that neither version has", async () => {
    await expect(compare({ provision_id: "DLM1512304" })).rejects.toThrow(
      `No section, clause, schedule, part or subpart with the ID DLM1512304 was found in either version (${EARLIER} and ${LATER}). The ID may belong to other legislation, or to a provision that neither version has. Cross-headings, definitions and the document itself have IDs too, but cannot be read on their own. Use get_table_of_contents to see the IDs in a version.`,
    );
    // Both sides are one version: it is named once.
    await expect(compare({ provision_id: "DLM1512304" }, EARLIER, EARLIER)).rejects.toThrow(
      notFoundIn("DLM1512304", EARLIER),
    );
  });

  it("does not call a relabelling a renumbering between versions that share a date", async () => {
    const LETTERED = `${EARLIER}B`;
    const documents = { [EARLIER]: EARLIER_XML, [LETTERED]: LATER_XML };
    for (const [from, to] of [
      [EARLIER, LETTERED],
      [LETTERED, EARLIER],
    ] as const) {
      const out = await compare({ provision_id: "DLM9000012" }, from, to, documents);
      const labels = from === EARLIER ? ["section 5", "section 5A"] : ["section 5A", "section 5"];
      expect(out.notes).toContain(
        `The provision with the ID DLM9000012 is labelled differently in the two versions: ${String(labels[0])} in ${from} and ${String(labels[1])} in ${to}.`,
      );
      expect(out.notes.join(" ")).toContain("Both versions have the same date");
      expect(out.notes.join(" ")).not.toContain("renumbered");
      // One side only: the same words whichever way round.
      const one = await compare({ provision_id: "DLM9000015" }, from, to, documents);
      expect(one.notes).toContain(
        `The provision with the ID DLM9000015 is in ${EARLIER} (as section 8) but not in ${LETTERED}.`,
      );
    }
  });

  it("gives the same notes as a label does for a same version and for unreadable XML", async () => {
    const same = await compare({ provision_id: "DLM9000012" }, EARLIER, EARLIER);
    expect(same).toMatchObject({ same_version: true, changed: false });
    expect(same.notes).toContain(
      "Both dates resolve to the same version, so nothing changed between them.",
    );
    expect(same.from.provision_id).toBe("DLM9000012");
    expect(same.to.provision_id).toBe("DLM9000012");

    const broken =
      '<act><body><prov id="DLM9000012"><label>5</label><heading>Main rule</heading></prov>' +
      "<prov><label>6</label><heading>Next</heading><prov.body><<</prov.body></prov></body></act>";
    const part = await compare({ provision_id: "DLM9000012" }, EARLIER, LATER, {
      [EARLIER]: EARLIER_XML,
      [LATER]: broken,
    });
    expect(part.notes.join(" ")).toContain(
      "at least one of these versions could not be read to the end",
    );
  });

  it("names the provision by its ID when it is too long to compare", async () => {
    const doc = (word: string): string =>
      `<act><body><prov id="DLM7"><label>1</label><heading>Long</heading><prov.body>${Array.from(
        { length: 2100 },
        (_, i) =>
          `<subprov><label>${String(i)}</label><para><text>${word} ${String(i)}</text></para></subprov>`,
      ).join("")}</prov.body></prov></body></act>`;
    await expect(
      compare({ provision_id: "DLM7" }, EARLIER, LATER, {
        [EARLIER]: doc("old"),
        [LATER]: doc("new"),
      }),
    ).rejects.toThrow(
      "The provision with the ID DLM7 is too long to compare line by line. Use get_provision_text on each version instead.",
    );
  });
});

describe("compare_versions by label, with the IDs in view", () => {
  const compare = (
    args: Record<string, string>,
    from = EARLIER,
    to = LATER,
    documents: Record<string, string> = DOCS,
  ) =>
    compareVersions.run(
      { work_id: WORK, from_version_id: from, to_version_id: to, ...args },
      deps([record(from), record(to)], "x", documents).deps,
      signal,
    );
  const follow = (id: string, versionId: string, as: string): string =>
    ` The same ID (${id}) is in ${versionId} as ${as}, so the provision may have been renumbered or moved: repeat the comparison with provision_id ${id} to follow it.`;

  it("does not pass text under one label off as one provision when the IDs differ", async () => {
    const out = await compare({ section: "6" });
    expect(compareVersions.outputSchema.parse(out)).toEqual(out);
    expect(out.from.provision_id).toBe("DLM9000013");
    expect(out.to.provision_id).toBe("LMS9000113");
    expect(out.notes).toContain(
      `section 6 has the ID DLM9000013 in ${EARLIER} and the ID LMS9000113 in ${LATER}, so the IDs do not show that it is the same provision in both versions. The diff compares the text under this label in each.`,
    );
  });

  it("says when only one side has an ID", async () => {
    const out = await compare({ section: "7" });
    expect(out.from).toMatchObject({ found: true, provision_id: null, provision_permalink: null });
    expect(out.to).toMatchObject({ found: true, provision_id: "LMS9000114" });
    expect(out.notes).toContain(
      `section 7 has no ID in ${EARLIER} and the ID LMS9000114 in ${LATER}, so the IDs do not show that it is the same provision in both versions. The diff compares the text under this label in each.`,
    );
    // The other way round (versions that share a date can be given in either order).
    const LETTERED = `${EARLIER}B`;
    const back = await compare({ section: "7" }, LETTERED, EARLIER, {
      [LETTERED]: LATER_XML,
      [EARLIER]: EARLIER_XML,
    });
    expect(back.notes).toContain(
      `section 7 has the ID LMS9000114 in ${LETTERED} and no ID in ${EARLIER}, so the IDs do not show that it is the same provision in both versions. The diff compares the text under this label in each.`,
    );
  });

  it("adds no ID note when the IDs agree, or when neither side has one", async () => {
    const agree = await compare({ section: "1" });
    expect(agree.from.provision_id).toBe("DLM9000003");
    expect(agree.to.provision_id).toBe("DLM9000003");
    const neither = await compare({ section: "9" });
    expect(neither.from).toMatchObject({ found: true, provision_id: null });
    expect(neither.to).toMatchObject({ found: true, provision_id: null });
    expect(neither.provision).toMatchObject({ provision_id: null, latest_url: null });
    for (const out of [agree, neither]) {
      expect(out.notes.join(" ")).not.toMatch(/\bID\b/u);
    }
  });

  it("points to the ID when the label is gone but the same ID is there under another label", async () => {
    const old = await compare({ section: "5" });
    expect(old.to.found).toBe(false);
    expect(old.notes).toContain(
      `section 5 does not exist in the later version under that label.${follow("DLM9000012", LATER, "section 5A")}`,
    );
    expect(old.notes.join(" ")).not.toContain("repealed or renumbered");

    const renamed = await compare({ section: "5A" });
    expect(renamed.from.found).toBe(false);
    expect(renamed.notes).toContain(
      `section 5A does not exist in the earlier version under that label.${follow("DLM9000012", EARLIER, "section 5")}`,
    );
    expect(renamed.notes.join(" ")).not.toContain("was added");
  });

  it("keeps the existing notes when the ID is not in the other version, or there is no ID", async () => {
    const gone = await compare({ section: "8" });
    expect(gone.notes).toContain(
      "section 8 does not exist in the later version (it was repealed or renumbered).",
    );
    const arrived = await compare({ section: "10" });
    expect(arrived.notes).toContain(
      "section 10 does not exist in the earlier version (it was added).",
    );
    // Section 7 has no ID in the earlier version, and is taken out of the later one.
    const without7 = LATER_XML.replace(/<prov id="LMS9000114">[\s\S]*?<\/prov>/u, "");
    const noId = await compare({ section: "7" }, EARLIER, LATER, {
      [EARLIER]: EARLIER_XML,
      [LATER]: without7,
    });
    expect(noId.notes).toContain(
      "section 7 does not exist in the later version (it was repealed or renumbered).",
    );
    for (const out of [gone, arrived, noId]) {
      expect(out.notes.join(" ")).not.toContain("The same ID");
    }
  });

  it("points to the ID between versions that share a date too, without an order in time", async () => {
    const LETTERED = `${EARLIER}B`;
    const documents = { [EARLIER]: EARLIER_XML, [LETTERED]: LATER_XML };
    const out = await compare({ section: "5" }, EARLIER, LETTERED, documents);
    expect(out.notes).toContain(
      `section 5 is in ${EARLIER} but not in ${LETTERED}.${follow("DLM9000012", LETTERED, "section 5A")}`,
    );
    const back = await compare({ section: "5" }, LETTERED, EARLIER, documents);
    expect(back.notes).toContain(
      `section 5 is in ${EARLIER} but not in ${LETTERED}.${follow("DLM9000012", LETTERED, "section 5A")}`,
    );
    for (const result of [out, back]) {
      expect(result.notes.join(" ")).not.toMatch(/earlier version|later version/u);
    }
  });
});

describe("describeProvision", () => {
  it("names each kind of provision in words", () => {
    const of = (
      kind: "section" | "schedule" | "part" | "subpart",
      label: string,
      schedule: string | null = null,
    ) => describeProvision({ kind, label, schedule });
    expect(of("section", "5A")).toBe("section 5A");
    expect(of("section", "3", "1")).toBe("clause 3 of schedule 1");
    expect(of("section", "3", "")).toBe("clause 3 of schedule (unnumbered)");
    expect(of("section", "")).toBe("section (unnumbered)");
    expect(of("schedule", "2")).toBe("schedule 2");
    expect(of("schedule", "")).toBe("schedule (unnumbered)");
    expect(of("part", "2")).toBe("Part 2");
    expect(of("part", "Part A", "1")).toBe("Part A");
    expect(of("subpart", "CB")).toBe("Subpart CB");
    expect(of("subpart", "")).toBe("Subpart");
  });
});
