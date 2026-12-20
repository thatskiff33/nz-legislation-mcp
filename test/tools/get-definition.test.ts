// get_definition (issue #181): matching, output, limits, caching and shared builds. The XML
// fixtures are real extracts; their sources are in their opening comments.
import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";
import { apiErrors, xmlErrors } from "../../src/api/errors.js";
import type { MemoryCache } from "../../src/api/cache.js";
import { readDefinitions } from "../../src/text/document.js";
import { getDefinition, MAX_TEXT_CHARS } from "../../src/tools/get-definition.js";
import { createTextCache } from "../../src/tools/get-provision-text.js";
import type { ToolDeps } from "../../src/tools/shared.js";
import { TEXT_SOURCE_NOTE } from "../../src/tools/text-common.js";
import { json } from "../api/fake-fetch.js";
import { chunked, loadXml } from "../text/xml.js";
import { cachedDeps, deps, signal, testClock } from "./harness.js";

const SITE = "https://www.legislation.govt.nz";
const ITA = "act_public_2007_97_en_2026-09-04";
const GST = "act_public_1985_141_en_2026-06-30";
const YA1_XML = loadXml("income-tax-act-2007-ya-1-extract.xml");
const YC20_XML = loadXml("income-tax-act-2007-bc-4-yc-20.xml");
const GST_XML = loadXml("goods-and-services-tax-act-1985-definitions-extract.xml");
const REVIEW_XML = loadXml("income-tax-act-2007-definitions-review-extract.xml");
const T0 = Date.UTC(2026, 11, 20);

const record = (versionId: string, title = "Income Tax Act 2007") =>
  json({ work_id: versionId.split("_en_")[0], version_id: versionId, title, formats: [] });

/** ToolDeps for one or more calls on the YA 1 extract (one version record per call). */
function itaDeps(calls = 1, xml = YA1_XML) {
  return deps(
    Array.from({ length: calls }, () => record(ITA)),
    "2026-12-20",
    { [ITA]: xml },
  ).deps;
}

const LIMITS_NOTE =
  "Only definition paragraphs whose headword is this term are listed, so the list may be incomplete: local overrides (a provision that applies a definition with changes, or as if part of it were omitted), definitions inside operative provisions, and definitions in other Acts are not detected.";
const CONTEXT_NOTE =
  "Which definition applies depends on context: check each match's lead_in and qualifier against the provision being applied. This tool does not choose between them.";
const POINTER_NOTE =
  "A pointer (is defined in, has the meaning given in) is given as written, with the IDs of the provisions these words link to, and is not followed. To read one, pass its provision_id to get_provision_text.";
const MAY_MISS =
  "A term defined in another term's paragraph, after that paragraph's headword, may not be detected.";

describe("get_definition", () => {
  it("returns a definition with its provision, lead-in and text", async () => {
    const out = await getDefinition.run(
      { version_id: ITA, term: "close company" },
      itaDeps(),
      signal,
    );
    expect(getDefinition.outputSchema.parse(out)).toEqual(out);
    expect(out).toMatchObject({
      work_id: "act_public_2007_97",
      version_id: ITA,
      version_date: "2026-09-04",
      title: "Income Tax Act 2007",
      permalink: `${SITE}/act/public/2007/97/en/2026-09-04/`,
      term: "close company",
      total_matches: 1,
      truncated: false,
      suggestions: [],
    });
    expect(out.matches).toEqual([
      {
        headwords: ["close company"],
        definition_id: "DLM1520898",
        repealed: false,
        provision: {
          label: "YA 1",
          heading: "Definitions",
          description: "section YA 1",
          provision_id: "DLM1520575",
          provision_permalink: `${SITE}/act/public/2007/97/en/2026-09-04/#DLM1520575`,
        },
        lead_in: "In this Act, unless the context requires otherwise,—",
        qualifier: null,
        pointer: null,
        text: expect.stringMatching(/^close company—\n {2}\(a\) means, at any time/u) as string,
      },
    ]);
    expect(out.matches[0]?.text.endsWith("(c) does not include a special corporate entity")).toBe(
      true,
    );
    expect(out.notes).toEqual([TEXT_SOURCE_NOTE, LIMITS_NOTE, CONTEXT_NOTE]);
  });

  it("ignores case and spacing, and nothing else", async () => {
    const d = itaDeps(2);
    const loose = await getDefinition.run(
      { version_id: ITA, term: " CLOSE   Company " },
      d,
      signal,
    );
    expect(loose.total_matches).toBe(1);
    expect(loose.term).toBe("CLOSE   Company");
    const hyphen = await getDefinition.run(
      { version_id: ITA, term: "arm’s length amount" },
      d,
      signal,
    );
    // The XML has a straight apostrophe here: a curly one is a different term.
    expect(hyphen.total_matches).toBe(0);
    expect(hyphen.suggestions).toEqual(["arm's length amount"]);
  });

  it("returns every match, repealed ones too, and never picks one", async () => {
    const d = itaDeps(2);
    const building = await getDefinition.run({ version_id: ITA, term: "building" }, d, signal);
    expect(building.matches.map((m) => [m.definition_id, m.repealed, m.qualifier, m.text])).toEqual(
      [
        ["LMS952045", false, "in subpart EE (Depreciation)", expect.any(String)],
        ["DLM3019638", true, null, "[Repealed] building"],
      ],
    );
    const premises = await getDefinition.run(
      { version_id: ITA, term: "business premises" },
      d,
      signal,
    );
    expect(premises.matches.map((m) => [m.provision?.description, m.lead_in, m.repealed])).toEqual([
      ["section DD 11", "In this subpart,—", true],
      ["section YA 1", "In this Act, unless the context requires otherwise,—", false],
    ]);
  });

  it("matches any headword of a paragraph, never a referenced term", async () => {
    const d = itaDeps(3);
    const hedging = await getDefinition.run({ version_id: ITA, term: "hedging" }, d, signal);
    expect(hedging.matches[0]?.headwords).toEqual(["hedge", "hedging"]);
    const referenced = await getDefinition.run(
      { version_id: ITA, term: "New Zealand resident" },
      d,
      signal,
    );
    expect(referenced.total_matches).toBe(0);
    // In this extract, "associated person" is only part of a headword that is a list.
    const listed = await getDefinition.run(
      { version_id: ITA, term: "associated person" },
      d,
      signal,
    );
    expect(listed.total_matches).toBe(0);
    expect(listed.suggestions).toEqual(["associated, associated person, person associated"]);
  });

  it("gives a pointer as written, with the IDs of the provisions it links to, and does not follow it", async () => {
    const out = await getDefinition.run(
      { version_id: ITA, term: "employee share scheme beneficiary" },
      itaDeps(),
      signal,
    );
    expect(out.matches[0]?.pointer).toEqual({
      words: "is defined in section CE 7C (Meaning of employee share scheme beneficiary)",
      references: [{ text: "section CE 7C", provision_id: "LMS92766" }],
    });
    expect(out.notes).toContain(POINTER_NOTE);
  });

  it("says when nothing matches, with suggestions only where a headword begins the same way", async () => {
    const d = itaDeps(2);
    const near = await getDefinition.run({ version_id: ITA, term: "close companies" }, d, signal);
    expect(near).toMatchObject({ total_matches: 0, matches: [], suggestions: ["close company"] });
    expect(near.notes).toContain(
      `No definition paragraph in ${ITA} has the headword "close companies". ${MAY_MISS} Headwords that begin the same way (suggestions, not matches): close company.`,
    );
    const far = await getDefinition.run({ version_id: ITA, term: "zebra" }, d, signal);
    expect(far.suggestions).toEqual([]);
    expect(far.notes).toContain(
      `No definition paragraph in ${ITA} has the headword "zebra". ${MAY_MISS}`,
    );
  });

  it("names a paragraph that lists the term with others in its opening words", async () => {
    // Only "estate" is marked as the headword of "estate in relation to land, interest in
    // relation to land, ..., interest in land, and similar terms" (YA 1, DLM1521239).
    const d = itaDeps(2, REVIEW_XML);
    const out = await getDefinition.run({ version_id: ITA, term: "Interest in land" }, d, signal);
    expect(out).toMatchObject({ total_matches: 0, suggestions: ["estate"] });
    expect(out.notes).toContain(
      '"Interest in land" is listed with other terms in the opening words of: estate (section YA 1 (definition_id DLM1521239)). Such a paragraph may define it too: read it to check.',
    );
    // A headword that is itself a list: named even when another paragraph matches exactly.
    const listed = await getDefinition.run(
      { version_id: ITA, term: "associated person" },
      itaDeps(1),
      signal,
    );
    expect(listed.suggestions[0]).toBe("associated, associated person, person associated");
    // A term that is the headword is not suggested as listed.
    const own = await getDefinition.run({ version_id: ITA, term: "estate" }, d, signal);
    expect(own).toMatchObject({ total_matches: 1, suggestions: [] });
  });

  it("does not name a paragraph that only mentions the term, after the definitions of", async () => {
    // "civil union partner" and "spouse" (DLM1520886, DLM1522700) mention full-time earner in
    // "the definitions of entitlement period, full-time earner, and separated person"; "right"
    // (DLM1522525) mentions hire purchase agreement inside parentheses.
    const d = itaDeps(3, REVIEW_XML);
    for (const term of ["full-time earner", "hire purchase agreement", "separated person"]) {
      const out = await getDefinition.run({ version_id: ITA, term }, d, signal);
      expect(out.notes.some((n) => n.includes("is listed with other terms"))).toBe(false);
      expect(out.suggestions).not.toContain("right");
    }
  });

  it("names neither a paragraph whose headword is the term, nor a one-item qualifier", async () => {
    const xml = `<act><body>${[
      // The term is this paragraph's headword, and also in its list.
      `<def-para id="DLM900001"><para><text><def-term>alpha</def-term>, alpha, beta, means x</text></para></def-para>`,
      // A qualifier that is the term alone, not a list.
      `<def-para id="DLM900002"><para><text><def-term>gamma</def-term>, alpha, means y</text></para></def-para>`,
    ].join("")}</body></act>`;
    const out = await getDefinition.run(
      { version_id: ITA, term: "alpha" },
      itaDeps(1, xml),
      signal,
    );
    expect(out).toMatchObject({ total_matches: 1, suggestions: [] });
    expect(out.notes.some((n) => n.includes("is listed with other terms"))).toBe(false);
  });

  it("names a paragraph for the last item of a list, after its and or or", async () => {
    // As in the Tax Administration Act's "earnings as an employee, employer, private domestic
    // worker, and self-employed person" (LMS185675): the last item follows ", and".
    const xml = `<act><body>${[
      `<def-para id="DLM900003"><para><text><def-term>earnings as an employee, employer, private domestic worker, and self-employed person</def-term> means x</text></para></def-para>`,
      `<def-para id="DLM900004"><para><text><def-term>s</def-term>, in u, v, or w, means y</text></para></def-para>`,
    ].join("")}</body></act>`;
    const d = itaDeps(2, xml);
    const last = await getDefinition.run(
      { version_id: ITA, term: "self-employed person" },
      d,
      signal,
    );
    expect(last.suggestions).toEqual([
      "earnings as an employee, employer, private domestic worker, and self-employed person",
    ]);
    const qualified = await getDefinition.run({ version_id: ITA, term: "w" }, d, signal);
    expect(qualified.suggestions[0]).toBe("s");
  });

  it("lists more than 10 paragraphs that list the term, then says there are more", async () => {
    const paras = Array.from(
      { length: 11 },
      (_, i) =>
        `<def-para id="DLM9${String(i).padStart(5, "0")}"><para><text><def-term>head ${String(i)}</def-term>, a, b, and c, means x</text></para></def-para>`,
    ).join("");
    const out = await getDefinition.run(
      { version_id: ITA, term: "b" },
      itaDeps(1, `<act><body>${paras}</body></act>`),
      signal,
    );
    expect(out.suggestions).toHaveLength(11);
    expect(out.notes.find((n) => n.startsWith('"b" is listed'))).toMatch(/head 9 .*; and more\./u);
  });

  it("offers at most 20 suggestions, and lists no more in the note", async () => {
    // 22 headwords that begin the same way, and one paragraph that lists the term.
    const paras = [
      ...Array.from(
        { length: 22 },
        (_, i) =>
          `<def-para><para><text><def-term>alpha ${String(i).padStart(2, "0")}</def-term> means x</text></para></def-para>`,
      ),
      `<def-para><para><text><def-term>zz</def-term>, alpha 99, and c, means x</text></para></def-para>`,
    ].join("");
    const out = await getDefinition.run(
      { version_id: ITA, term: "alpha 99" },
      itaDeps(1, `<act><body>${paras}</body></act>`),
      signal,
    );
    const twenty = Array.from({ length: 20 }, (_, i) => `alpha ${String(i).padStart(2, "0")}`);
    expect(out.suggestions).toEqual(["zz", ...twenty.slice(0, 19)]);
    expect(out.notes).toContain(
      `No definition paragraph in ${ITA} has the headword "alpha 99". ${MAY_MISS} Headwords that begin the same way (suggestions, not matches): ${twenty.join("; ")}.`,
    );
  });

  it("does not match a defined term outside a definition paragraph (YC 20, BC 4)", async () => {
    const d = itaDeps(2, YC20_XML);
    for (const term of ["excluded option", "net income"]) {
      const out = await getDefinition.run({ version_id: ITA, term }, d, signal);
      expect(out.total_matches, term).toBe(0);
    }
  });

  it("reads another Act's definitions", async () => {
    const d = deps(
      [
        record(GST, "Goods and Services Tax Act 1985"),
        record(GST, "Goods and Services Tax Act 1985"),
      ],
      "2026-12-20",
      { [GST]: GST_XML },
    ).deps;
    const authority = await getDefinition.run({ version_id: GST, term: "authority" }, d, signal);
    expect(authority.matches[0]).toMatchObject({
      headwords: ["Taxation Review Authority", "Authority"],
      provision: { description: "section 2", provision_id: "DLM81045" },
      lead_in: "In this Act, other than in section 12, unless the context otherwise requires,—",
    });
    const taxpayer = await getDefinition.run({ version_id: GST, term: "taxpayer" }, d, signal);
    expect(taxpayer.matches[0]?.pointer?.references).toEqual([
      { text: "section YA 1", provision_id: "DLM1520575" },
    ]);
  });

  it("gives every cross-reference in a pointer, in order", async () => {
    const out = await getDefinition.run(
      { version_id: ITA, term: "full-time earner" },
      itaDeps(1, REVIEW_XML),
      signal,
    );
    expect(out.matches[0]?.pointer?.references).toEqual([
      { text: "section MA 7", provision_id: "DLM1518419" },
      { text: "subparts MA to MG", provision_id: "DLM1518406" },
      { text: "MZ", provision_id: "DLM1518621" },
    ]);
    expect(out.notes).toContain(POINTER_NOTE);
  });

  it("returns a definition outside any provision, and a target with no ID", async () => {
    const xml = `<act><body><def-para><para><text><def-term>loose</def-term> is defined in <intref>section 9</intref></text></para></def-para></body></act>`;
    const out = await getDefinition.run(
      { version_id: ITA, term: "loose" },
      itaDeps(1, xml),
      signal,
    );
    expect(out.matches[0]).toMatchObject({
      provision: null,
      lead_in: null,
      pointer: { references: [{ text: "section 9", provision_id: null }] },
    });
  });

  it("validates its input", () => {
    const parse = (args: unknown) => getDefinition.inputSchema.safeParse(args).success;
    expect(parse({ version_id: ITA, term: "close company" })).toBe(true);
    expect(parse({ work_id: "act_public_2007_97", as_at: "2026-09-04", term: "tax" })).toBe(true);
    expect(parse({ version_id: ITA, term: "" })).toBe(false);
    expect(parse({ version_id: ITA, term: "tax\u0007" })).toBe(false);
    expect(parse({ version_id: ITA, term: "x".repeat(201) })).toBe(false);
    expect(parse({ version_id: ITA })).toBe(false);
    expect(parse({ term: "tax" })).toBe(false);
    expect(parse({ version_id: ITA, term: "tax", section: "YA 1" })).toBe(false);
  });

  it("falls back to the API title when the XML has none", async () => {
    const xml = `<act><body><prov><label>1</label><prov.body><para><def-para><para><text><def-term>a</def-term> means b</text></para></def-para></para></prov.body></prov></body></act>`;
    const out = await getDefinition.run({ version_id: ITA, term: "a" }, itaDeps(1, xml), signal);
    expect(out.title).toBe("Income Tax Act 2007");
    // No IDs in this XML: nothing to link to.
    expect(out.matches[0]).toMatchObject({
      definition_id: null,
      provision: { label: "1", provision_id: null, provision_permalink: null },
    });
  });
});

describe("limits", () => {
  /** A document with definitions of "x": `inside` in a section, then `outside` in none. */
  function many(inside: number, outside: number, text = "means y"): string {
    const def = (id: string) =>
      `<def-para${id}><para><text><def-term>x</def-term> ${text}</text></para></def-para>`;
    const ids = Array.from({ length: inside }, (_, i) => def(` id="DLM${String(100 + i)}"`));
    return `<act><cover><title>Limits Act</title></cover><body><prov id="DLM1"><label>1</label><heading>Definitions</heading><prov.body><para>${ids.join("")}</para></prov.body></prov>${Array.from({ length: outside }, () => def("")).join("")}</body></act>`;
  }

  it("returns at most 10 matches, and names the rest", async () => {
    const out = await getDefinition.run(
      { version_id: ITA, term: "x" },
      itaDeps(1, many(11, 1)),
      signal,
    );
    expect(out).toMatchObject({ total_matches: 12, truncated: true });
    expect(out.matches).toHaveLength(10);
    expect(out.notes).toContain(
      `Showing 10 of 12 matches: the limit of 10 matches or 30,000 characters was reached. Not shown: section 1 (definition_id DLM110); outside any provision. Read them with get_provision_text and the provision's provision_id.`,
    );
  });

  it("stops before the character limit, and lists at most 25 of the rest", async () => {
    const long = `means ${"y".repeat(12_000)}`;
    const out = await getDefinition.run(
      { version_id: ITA, term: "x" },
      itaDeps(1, many(30, 0, long)),
      signal,
    );
    expect(out.matches).toHaveLength(2);
    const note = out.notes.find((n) => n.startsWith("Showing 2 of 30 matches"));
    expect(note).toContain("(definition_id DLM126); and more. Read them");
  });

  it("cuts a first match that is longer than the character limit", async () => {
    const out = await getDefinition.run(
      { version_id: ITA, term: "x" },
      itaDeps(1, many(1, 0, `means ${"y".repeat(MAX_TEXT_CHARS)}`)),
      signal,
    );
    expect(out.truncated).toBe(true);
    expect(out.matches[0]?.text).toMatch(
      /y\n\[Text cut at 30,000 characters: read the whole provision with get_provision_text and its provision_id\.\]$/u,
    );
    expect(out.notes).toContain("The text of the first match was cut at the character limit.");
  });
});

describe("caching and shared reads", () => {
  it("reads the XML once per version, and says when a result used the kept copy", async () => {
    const clock = testClock(T0);
    const { deps: d, downloads } = cachedDeps([record(ITA), record(ITA), record(ITA)], clock.now, {
      [ITA]: YA1_XML,
    });
    const first = await getDefinition.run({ version_id: ITA, term: "building" }, d, signal);
    expect(first.notes.join(" ")).not.toContain("cache");
    clock.at(T0 + 60 * 60 * 1000);
    const second = await getDefinition.run({ version_id: ITA, term: "close company" }, d, signal);
    expect(second.total_matches).toBe(1);
    expect(downloads()).toBe(1);
    expect(second.notes.at(-1)).toContain(
      "Some or all of this result came from this server's cache.",
    );
    // A refresh reads the XML again.
    await getDefinition.run({ version_id: ITA, term: "close company", refresh: true }, d, signal);
    expect(downloads()).toBe(2);
  });

  it("weighs the kept definitions by their own size", async () => {
    const clock = testClock(T0);
    const { deps: d } = cachedDeps([record(ITA), record(ITA), record(ITA)], clock.now, {
      [ITA]: YA1_XML,
    });
    await getDefinition.run({ version_id: ITA, term: "tax" }, d, signal);
    const { title, definitions, targets } = await readDefinitions(chunked(YA1_XML));
    // The items of a list in a headword or qualifier count too ("associated, associated person,
    // person associated" in this extract).
    const listed = (words: string) => {
      const items = words.split(/,\s*(?:(?:and|or)\s+)?/u).map((w) => w.trim().toLowerCase());
      return items.length > 1 ? items.filter((w) => w !== "").join("").length : 0;
    };
    const expected = definitions.reduce(
      (sum, e) =>
        sum +
        e.text.length +
        e.headwords.join("").length +
        (e.qualifier?.length ?? 0) +
        (e.pointer?.words.length ?? 0) +
        [...e.headwords, e.qualifier ?? ""].reduce((n, w) => n + listed(w), 0) +
        256,
      // The places lists of defined terms link to: 64 each (#182).
      title.length + targets.size * 64,
    );
    expect(targets.size).toBeGreaterThan(definitions.length);
    expect(definitions.some((e) => listed(e.headwords.join("")) > 0)).toBe(true);
    expect((d.textCache as MemoryCache).weight).toBe(expected);
  });

  it.each([
    ["is not found (404)", xmlErrors.notFound(ITA, "https://example.test/"), 3],
    ["is unavailable (503)", xmlErrors.unavailable(503), 2],
  ])(
    "a refresh whose XML download %s: the kept copy is dropped only for a 404",
    async (_name, failure, downloadsAfter) => {
      const clock = testClock(T0);
      const { deps: d, downloads } = cachedDeps(
        [record(ITA), record(ITA), record(ITA)],
        clock.now,
        { [ITA]: YA1_XML },
      );
      await getDefinition.run({ version_id: ITA, term: "tax" }, d, signal);
      const failing: ToolDeps = {
        ...d,
        xml: (...args) => {
          void d.xml(...args); // counted as a download
          return { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(failure) }) };
        },
      };
      await expect(
        getDefinition.run({ version_id: ITA, term: "tax", refresh: true }, failing, signal),
      ).rejects.toBe(failure);
      await getDefinition.run({ version_id: ITA, term: "tax" }, d, signal);
      expect(downloads()).toBe(downloadsAfter);
    },
  );

  it("does not keep a read that stopped part-way, and a refresh like that drops the kept copy", async () => {
    const clock = testClock(T0);
    const broken = `${YA1_XML.slice(0, YA1_XML.indexOf('<def-para id="DLM1520900"'))}<<`;
    const { deps: d, downloads } = cachedDeps([record(ITA), record(ITA), record(ITA)], clock.now, {
      [ITA]: broken,
    });
    const partial = await getDefinition.run({ version_id: ITA, term: "close company" }, d, signal);
    expect(partial.total_matches).toBe(1);
    expect(partial.notes).toContain(
      "The official XML of this version could not be read to the end, so definitions after that point are missing. Try again, or check the version on legislation.govt.nz.",
    );
    await getDefinition.run({ version_id: ITA, term: "close company" }, d, signal);
    expect(downloads()).toBe(2);

    const { deps: kept, downloads: keptDownloads } = cachedDeps(
      [record(ITA), record(ITA), record(ITA)],
      clock.now,
      {
        [ITA]: YA1_XML,
      },
    );
    await getDefinition.run({ version_id: ITA, term: "tax" }, kept, signal);
    const brokenSource: ToolDeps = {
      ...kept,
      xml: (versionId, s) => {
        void kept.xml(versionId, s);
        return chunked(broken);
      },
    };
    await getDefinition.run({ version_id: ITA, term: "tax", refresh: true }, brokenSource, signal);
    await getDefinition.run({ version_id: ITA, term: "tax" }, kept, signal);
    expect(keptDownloads()).toBe(3);
  });

  /** An XML source that waits until released, and records the signal of each read. */
  function gated(xml: string) {
    const { promise: gate, resolve: release } = Promise.withResolvers<undefined>();
    const signals: AbortSignal[] = [];
    const source: ToolDeps["xml"] = (_versionId, s) => {
      signals.push(s);
      return (async function* () {
        await gate;
        if (s.aborted) throw apiErrors.cancelled();
        yield xml;
      })();
    };
    return {
      source,
      release: () => {
        release(undefined);
      },
      signals,
    };
  }

  /** An XML source whose reads each wait for their own release, and record their signals. */
  function gatedEach(...xmls: string[]) {
    const gates: (() => void)[] = [];
    const signals: AbortSignal[] = [];
    const source: ToolDeps["xml"] = (_versionId, s) => {
      const xml = String(xmls[Math.min(signals.length, xmls.length - 1)]);
      signals.push(s);
      const { promise: gate, resolve } = Promise.withResolvers<undefined>();
      gates.push(() => {
        resolve(undefined);
      });
      return (async function* () {
        await gate;
        if (s.aborted) throw apiErrors.cancelled();
        yield xml;
      })();
    };
    return { source, release: (i: number) => gates[i]?.(), signals };
  }

  /** Lets pending promises and fetches settle. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("shares one read between concurrent calls, and one caller's cancellation does not stop it", async () => {
    const { source, release, signals } = gated(YA1_XML);
    const d: ToolDeps = { ...itaDeps(3), xml: source };
    const first = new AbortController();
    const a = getDefinition.run({ version_id: ITA, term: "building" }, d, first.signal);
    const b = getDefinition.run({ version_id: ITA, term: "close company" }, d, signal);
    await settle();
    expect(signals).toHaveLength(1);
    first.abort();
    await expect(a).rejects.toMatchObject({ kind: "cancelled" });
    release();
    expect((await b).total_matches).toBe(1);
    expect(signals[0]?.aborted).toBe(false);
    // A call that is already cancelled does not start or join a read.
    await expect(
      getDefinition.run({ version_id: ITA, term: "tax" }, d, AbortSignal.abort()),
    ).rejects.toMatchObject({ kind: "cancelled" });
  });

  it("does not start a read for a call cancelled after its version was chosen", async () => {
    const { source, signals } = gated(YA1_XML);
    const controller = new AbortController();
    const base = itaDeps(0);
    const d: ToolDeps = {
      ...base,
      xml: source,
      client: {
        getVersion: () => {
          controller.abort();
          return Promise.resolve({
            work_id: "act_public_2007_97",
            version_id: ITA,
            title: "Income Tax Act 2007",
            formats: [],
          });
        },
      } as unknown as ToolDeps["client"],
    };
    await expect(
      getDefinition.run({ version_id: ITA, term: "tax" }, d, controller.signal),
    ).rejects.toMatchObject({ kind: "cancelled" });
    expect(signals).toHaveLength(0);
  });

  it("stops a shared read once every call waiting on it is cancelled", async () => {
    const { source, release, signals } = gated(YA1_XML);
    const d: ToolDeps = { ...itaDeps(2), xml: source };
    const [one, two] = [new AbortController(), new AbortController()];
    // Each outcome is caught at once, so the first rejection is handled while the test waits.
    const a = getDefinition
      .run({ version_id: ITA, term: "tax" }, d, one.signal)
      .catch((error: unknown) => error);
    const b = getDefinition
      .run({ version_id: ITA, term: "tax" }, d, two.signal)
      .catch((error: unknown) => error);
    await settle();
    one.abort();
    // The first caller's own clean-up has run before the second leaves.
    await settle();
    expect(signals[0]?.aborted).toBe(false);
    two.abort();
    expect(signals[0]?.aborted).toBe(true);
    release();
    expect(await a).toMatchObject({ kind: "cancelled" });
    expect(await b).toMatchObject({ kind: "cancelled" });
  });

  it("starts a new read for a call that comes after every caller of a read has left", async () => {
    const { source, release, signals } = gated(YA1_XML);
    const d: ToolDeps = { ...itaDeps(2), xml: source };
    const one = new AbortController();
    const a = getDefinition.run({ version_id: ITA, term: "tax" }, d, one.signal);
    await settle();
    one.abort();
    await expect(a).rejects.toMatchObject({ kind: "cancelled" });
    // The read is stopping but has not settled: a new call must not join it.
    const c = getDefinition.run({ version_id: ITA, term: "close company" }, d, signal);
    await settle();
    expect(signals.map((s) => s.aborted)).toEqual([true, false]);
    release();
    expect((await c).total_matches).toBe(1);
  });

  it("forgets a caller that has finished, so cancelling it later changes nothing", async () => {
    const { source, release, signals } = gated(YA1_XML);
    const d: ToolDeps = { ...itaDeps(2), xml: source };
    const one = new AbortController();
    const a = getDefinition.run({ version_id: ITA, term: "close company" }, d, one.signal);
    const b = getDefinition.run({ version_id: ITA, term: "close company" }, d, signal);
    await settle();
    release();
    expect((await a).total_matches).toBe(1);
    expect(getEventListeners(one.signal, "abort")).toHaveLength(0);
    one.abort();
    expect((await b).total_matches).toBe(1);
    expect(signals[0]?.aborted).toBe(false);
  });

  it("does not let an older read replace the copy a refresh stored", async () => {
    // Read 0 (an ordinary call) has the YA 1 extract; read 1 (a refresh) has the review extract.
    const { source, release, signals } = gatedEach(YA1_XML, REVIEW_XML);
    const d: ToolDeps = { ...itaDeps(3), xml: source, textCache: createTextCache() };
    const a = getDefinition.run({ version_id: ITA, term: "estate" }, d, signal);
    await settle();
    const b = getDefinition.run({ version_id: ITA, term: "estate", refresh: true }, d, signal);
    await settle();
    release(1);
    expect((await b).total_matches).toBe(1);
    release(0);
    expect((await a).total_matches).toBe(0);
    // The kept copy is the refresh's.
    const c = await getDefinition.run({ version_id: ITA, term: "estate" }, d, signal);
    expect(c.total_matches).toBe(1);
    expect(signals).toHaveLength(2);
  });

  it("lets a call join a refresh's read after an older read has settled", async () => {
    const { source, release, signals } = gatedEach(YA1_XML);
    const d: ToolDeps = { ...itaDeps(3), xml: source };
    const a = getDefinition.run({ version_id: ITA, term: "tax" }, d, signal);
    await settle();
    const b = getDefinition.run({ version_id: ITA, term: "tax", refresh: true }, d, signal);
    await settle();
    release(0);
    await a;
    const c = getDefinition.run({ version_id: ITA, term: "tax" }, d, signal);
    await settle();
    expect(signals).toHaveLength(2);
    release(1);
    await Promise.all([b, c]);
  });

  it("does not keep an older read after a refresh's 404 dropped the kept copy", async () => {
    // Read 0 (a refresh) waits; read 1 (a later refresh) is answered 404 and drops the copy.
    const { promise: gate, resolve: open } = Promise.withResolvers<undefined>();
    let reads = 0;
    const source: ToolDeps["xml"] = () => {
      reads += 1;
      const n = reads;
      return (async function* () {
        if (n === 2) throw xmlErrors.notFound(ITA, "https://example.test/");
        if (n === 1) await gate;
        yield YA1_XML;
      })();
    };
    const d: ToolDeps = { ...itaDeps(4), xml: source, textCache: createTextCache() };
    const a = getDefinition.run({ version_id: ITA, term: "tax", refresh: true }, d, signal);
    await settle();
    await expect(
      getDefinition.run({ version_id: ITA, term: "tax", refresh: true }, d, signal),
    ).rejects.toMatchObject({ kind: "not_found" });
    open(undefined);
    await a;
    // Read 0 started before the drop, so it was not kept: the next call reads again.
    await getDefinition.run({ version_id: ITA, term: "tax" }, d, signal);
    expect(reads).toBe(3);
    // That read started after the drop, so it was kept.
    await getDefinition.run({ version_id: ITA, term: "tax" }, d, signal);
    expect(reads).toBe(3);
  });

  it("does not join a read that started before a refresh call", async () => {
    const { source, release, signals } = gated(YA1_XML);
    const d: ToolDeps = { ...itaDeps(3), xml: source };
    const a = getDefinition.run({ version_id: ITA, term: "tax" }, d, signal);
    await settle();
    const b = getDefinition.run({ version_id: ITA, term: "tax", refresh: true }, d, signal);
    await settle();
    // A later ordinary call joins the newer read.
    const c = getDefinition.run({ version_id: ITA, term: "tax" }, d, signal);
    await settle();
    expect(signals).toHaveLength(2);
    release();
    await Promise.all([a, b, c]);
  });

  it("works with the text cache off", async () => {
    const out = await getDefinition.run({ version_id: ITA, term: "tax" }, itaDeps(), signal);
    expect(out.total_matches).toBe(0);
    // A refresh answered 404 has no kept copy to drop.
    const missing: ToolDeps = {
      ...itaDeps(),
      xml: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject(xmlErrors.notFound(ITA, "https://example.test/")),
        }),
      }),
    };
    await expect(
      getDefinition.run({ version_id: ITA, term: "tax", refresh: true }, missing, signal),
    ).rejects.toMatchObject({ kind: "not_found" });
    expect(createTextCache().size).toBe(0);
  });
});
