// Opt-in lists of defined terms on get_provision_text (issue #182).
import { describe, expect, it } from "vitest";
import { MAX_TERM_LINKS, readDefinitions, readLegislation } from "../../src/text/document.js";
import { getDefinition } from "../../src/tools/get-definition.js";
import { DEFINED_TERMS_NOTE, getProvisionText } from "../../src/tools/get-provision-text.js";
import { json } from "../api/fake-fetch.js";
import { chunked, loadXml } from "../text/xml.js";
import { cachedDeps, deps, signal, testClock } from "./harness.js";

const ITA = "act_public_2007_97_en_2026-09-04";
const LISTS_XML = loadXml("income-tax-act-2007-defined-term-lists.xml");
const T0 = Date.UTC(2026, 11, 21);
const NO_LIST_NOTE = "The official XML gives no list of defined terms for this provision.";
const FIRST_PAGE_NOTE = "defined_terms is given on the first page only (offset 0).";

const record = (versionId: string) =>
  json({
    work_id: versionId.split("_en_")[0],
    version_id: versionId,
    title: "Income Tax Act 2007",
    formats: [],
  });

/** ToolDeps for `calls` uncached calls on one document. */
function itaDeps(calls: number, xml = LISTS_XML) {
  return deps(
    Array.from({ length: calls }, () => record(ITA)),
    "2026-12-21",
    { [ITA]: xml },
  ).deps;
}

describe("get_provision_text with include_defined_terms", () => {
  it("returns the list with the paragraph and provision of each definition (YC 15)", async () => {
    const out = await getProvisionText.run(
      { version_id: ITA, section: "YC 15", include_defined_terms: true },
      itaDeps(1),
      signal,
    );
    expect(getProvisionText.outputSchema.parse(out)).toEqual(out);
    const YA1 = "DLM1520575";
    expect(out.defined_terms).toEqual([
      // A headword: the paragraph it heads.
      { term: "company", definition_id: "DLM1520936", provision_id: YA1 },
      // A link to the paragraph itself.
      { term: "continuity provisions", definition_id: "DLM1520977", provision_id: YA1 },
      { term: "director", definition_id: "DLM1521137", provision_id: YA1 },
      { term: "less than 10% holder", definition_id: "DLM1521755", provision_id: YA1 },
      // A term defined inside another term's paragraph: that paragraph.
      { term: "recognised exchange", definition_id: "DLM1521864", provision_id: YA1 },
      { term: "share", definition_id: "DLM1522596", provision_id: YA1 },
      { term: "trustee", definition_id: "DLM1522895", provision_id: YA1 },
      // Not in the document (as in the source, DLM1522892).
      { term: "unit trust", definition_id: null, provision_id: null },
      { term: "widely-held trust", definition_id: "DLM1522949", provision_id: YA1 },
    ]);
    expect(out.notes).toContain(DEFINED_TERMS_NOTE);
    expect(out.notes).not.toContain(NO_LIST_NOTE);
  });

  it("gives the provision, and no paragraph, for a term defined in a provision's body (LE 2B)", async () => {
    const out = await getProvisionText.run(
      { version_id: ITA, section: "LE 2B", include_defined_terms: true },
      itaDeps(1),
      signal,
    );
    expect(out.defined_terms).toContainEqual({
      term: "income tax",
      definition_id: null,
      provision_id: "DLM1522977",
    });
    expect(out.defined_terms).toContainEqual({
      term: "policyholder base allowable deduction",
      definition_id: "DLM3110655",
      provision_id: "DLM1520575",
    });
  });

  it("leaves the result unchanged without the flag, or with it false", async () => {
    const plain = await getProvisionText.run(
      { version_id: ITA, section: "YC 15" },
      itaDeps(1),
      signal,
    );
    const off = await getProvisionText.run(
      { version_id: ITA, section: "YC 15", include_defined_terms: false },
      itaDeps(1),
      signal,
    );
    expect(JSON.stringify(off)).toBe(JSON.stringify(plain));
    expect(plain).not.toHaveProperty("defined_terms");
    expect(plain.notes.join(" ")).not.toContain("defined_terms");
  });

  it("returns the list on the first page only, and does not carry the flag forward", async () => {
    const d = itaDeps(2);
    const first = await getProvisionText.run(
      { version_id: ITA, section: "YC 15", include_defined_terms: true, max_chars: 1000 },
      d,
      signal,
    );
    expect(first.defined_terms).toHaveLength(9);
    expect(first.continue_with).not.toHaveProperty("include_defined_terms");
    const second = await getProvisionText.run(
      { ...first.continue_with, include_defined_terms: true },
      d,
      signal,
    );
    expect(second).not.toHaveProperty("defined_terms");
    expect(second.notes).toContain(FIRST_PAGE_NOTE);
    expect(second.notes).not.toContain(DEFINED_TERMS_NOTE);
  });

  it("says so when the provision has no list, without reading the definitions", async () => {
    const clock = testClock(T0);
    const { deps: d, downloads } = cachedDeps([record(ITA)], clock.now, { [ITA]: LISTS_XML });
    const out = await getProvisionText.run(
      { version_id: ITA, section: "YA 1", include_defined_terms: true },
      d,
      signal,
    );
    expect(out.defined_terms).toEqual([]);
    expect(out.notes).toEqual(expect.arrayContaining([DEFINED_TERMS_NOTE, NO_LIST_NOTE]));
    expect(downloads()).toBe(1);
  });

  it("keeps one rendering whatever the flag, and shares the definitions with get_definition", async () => {
    const clock = testClock(T0);
    const { deps: d, downloads } = cachedDeps([record(ITA)], clock.now, { [ITA]: LISTS_XML });
    const plain = await getProvisionText.run({ version_id: ITA, section: "YC 15" }, d, signal);
    expect(downloads()).toBe(1);
    // The rendering is reused; only the definitions are read, once.
    const flagged = await getProvisionText.run(
      { version_id: ITA, section: "YC 15", include_defined_terms: true },
      d,
      signal,
    );
    expect(flagged.text).toBe(plain.text);
    expect(downloads()).toBe(2);
    await getProvisionText.run(
      { version_id: ITA, section: "LE 2B", include_defined_terms: true },
      d,
      signal,
    );
    expect(downloads()).toBe(3);
    const definition = await getDefinition.run({ version_id: ITA, term: "director" }, d, signal);
    expect(definition.matches[0]?.definition_id).toBe("DLM1521137");
    expect(downloads()).toBe(3);
  });

  it("says when the definitions could not all be read", async () => {
    const broken = `${LISTS_XML.slice(0, LISTS_XML.indexOf('<prov id="DLM1522977"'))}<<`;
    const out = await getProvisionText.run(
      { version_id: ITA, section: "LE 2B", include_defined_terms: true },
      itaDeps(1, broken),
      signal,
    );
    // YA 2 was not reached.
    expect(out.defined_terms).toContainEqual({
      term: "income tax",
      definition_id: null,
      provision_id: null,
    });
    expect(out.defined_terms).toContainEqual({
      term: "amount",
      definition_id: "DLM1520675",
      provision_id: "DLM1520575",
    });
    expect(out.notes).toContain(
      "The official XML of this version could not be read to the end, so a definition that was not reached shows as null. Try again, or use get_definition.",
    );
  });

  it("caps the list, and says so", async () => {
    const id = "act_public_2099_5_en_2099-01-01";
    const terms = Array.from(
      { length: MAX_TERM_LINKS + 5 },
      (_, i) => `<term href="DLM${String(i + 1)}">term ${String(i)}</term>`,
    ).join("");
    const xml = `<act><body><prov><label>1</label><heading>H</heading><prov.body><subprov><label/><para><text>x</text></para></subprov></prov.body><ird.aids><term.list><term>no link</term>${terms}</term.list></ird.aids></prov></body></act>`;
    const out = await getProvisionText.run(
      { version_id: id, section: "1", include_defined_terms: true },
      deps([record(id)], "x", { [id]: xml }).deps,
      signal,
    );
    expect(out.defined_terms).toHaveLength(MAX_TERM_LINKS);
    // A term with no link has no definition to point to.
    expect(out.defined_terms?.[0]).toEqual({
      term: "no link",
      definition_id: null,
      provision_id: null,
    });
    expect(out.notes).toContain(
      `defined_terms lists the first ${String(MAX_TERM_LINKS)} distinct terms of this text's lists; the rest are left out.`,
    );
  });
});

describe("reading lists of defined terms", () => {
  /** An Act with one section, `extra` inside it. */
  const act = (extra: string, after = "") =>
    `<act><body><prov id="DLM10"><label>1</label><heading>H</heading><prov.body><subprov><label/><para><text>x</text></para></subprov></prov.body>${extra}</prov>${after}</body></act>`;
  const read = async (xml: string) =>
    (await readLegislation(chunked(xml, 7), { target: { section: "1" } })).terms;

  it("keeps each term once, as written, and drops empty ones", async () => {
    const terms = await read(
      act(
        '<ird.aids id="DLM11"><term.list> <term href="DLM1">tax  year</term> <term href="DLM1">tax year</term><term href="DLM2">tax year</term><term>no link</term><term href="DLM3"> </term></term.list></ird.aids>',
      ),
    );
    expect(terms).toEqual({
      links: [
        { term: "tax year", href: "DLM1" },
        { term: "tax year", href: "DLM2" },
        { term: "no link", href: null },
      ],
      truncated: false,
    });
  });

  it("reads only lists in ird.aids, of this Act, in the element read", async () => {
    const terms = await read(
      act(
        '<term.list><term href="DLM1">bare</term></term.list>' +
          '<prov.body><amend><quote.in quote="1"><prov><label>9</label><ird.aids><term.list><term href="DLM2">quoted</term></term.list></ird.aids></prov></quote.in></amend></prov.body>',
        '<prov><label>2</label><heading>H</heading><ird.aids><term.list><term href="DLM3">other</term></term.list></ird.aids></prov>',
      ),
    );
    expect(terms).toEqual({ links: [], truncated: false });
  });

  it("gathers the lists of every provision in a part chosen by ID", async () => {
    const prov = (label: string, term: string) =>
      `<prov><label>${label}</label><heading>H</heading><ird.aids><term.list><term href="DLM1">tax</term><term href="DLM2">${term}</term></term.list></ird.aids></prov>`;
    const xml = `<act><body><part id="DLM20"><label>1</label><heading>P</heading>${prov("1", "a")}${prov("2", "b")}</part></body></act>`;
    const doc = await readLegislation(chunked(xml), { target: { id: "DLM20" } });
    expect(doc.terms.links.map((l) => l.term)).toEqual(["tax", "a", "b"]);
  });

  it("gives the lists of the provision chosen, not of a repealed one with the same label", async () => {
    const xml = `<act><body><prov deletion-status="repealed"><label>1</label><heading>Old</heading><ird.aids><term.list><term href="DLM1">old</term></term.list></ird.aids></prov><prov><label>1</label><heading>New</heading><ird.aids><term.list><term href="DLM2">new</term></term.list></ird.aids></prov></body></act>`;
    const doc = await readLegislation(chunked(xml), { target: { section: "1" } });
    expect(doc.found?.heading).toBe("New");
    expect(doc.terms.links).toEqual([{ term: "new", href: "DLM2" }]);
  });

  it("records where each defined term and paragraph of this Act sits", async () => {
    const xml = `<act><body><prov id="DLM30"><label>1</label><heading>H</heading><prov.body><subprov><label/><para><text>In this Act,—</text>
      <def-para id="DLM31"><text><def-term id="DLM32">alpha</def-term> means <def-term id="DLM33">beta</def-term></text>
        <def-para id="DLM34"><text><def-term id="DLM35">gamma</def-term> means g</text></def-para></def-para>
      <def-para><text><def-term id="DLM36">delta</def-term> means d</text></def-para>
      <def-para id="DLM31"><text><def-term>epsilon</def-term> means e</text></def-para>
      <text>Here, <def-term id="DLM37">zeta</def-term> means z.</text>
      <amend><quote.in quote="1"><def-para id="DLM38"><text><def-term id="DLM39">eta</def-term> means h</text></def-para></quote.in></amend>
      </para></subprov></prov.body></prov></body>
      <schedule.group><schedule id="DLM40"><label>1</label><heading>S</heading><para><text><def-term id="DLM41">theta</def-term></text></para></schedule></schedule.group>
      <def-term id="DLM42">iota</def-term></act>`;
    const { targets } = await readDefinitions(chunked(xml));
    expect(Object.fromEntries(targets)).toEqual({
      DLM31: { definitionId: "DLM31", provisionId: "DLM30" },
      DLM32: { definitionId: "DLM31", provisionId: "DLM30" },
      // A later term of a paragraph: that paragraph.
      DLM33: { definitionId: "DLM31", provisionId: "DLM30" },
      // A paragraph nested in another: the inner one.
      DLM34: { definitionId: "DLM34", provisionId: "DLM30" },
      DLM35: { definitionId: "DLM34", provisionId: "DLM30" },
      // In a paragraph with no ID.
      DLM36: { definitionId: null, provisionId: "DLM30" },
      // Defined in the body of a provision.
      DLM37: { definitionId: null, provisionId: "DLM30" },
      DLM41: { definitionId: null, provisionId: "DLM40" },
      DLM42: { definitionId: null, provisionId: null },
    });
  });
});
