// readDefinitions: every definition paragraph of a document, through the same reader and text
// writer as readLegislation (issue #181). The fixtures are real extracts; their sources are in
// their opening comments.
import { describe, expect, it } from "vitest";
import { ApiError } from "../../src/api/errors.js";
import { readDefinitions, readLegislation, type DefinitionEntry } from "../../src/text/document.js";
import { chunked, loadXml } from "./xml.js";

const YA1 = loadXml("income-tax-act-2007-ya-1-extract.xml");
const YC20 = loadXml("income-tax-act-2007-bc-4-yc-20.xml");
const GST = loadXml("goods-and-services-tax-act-1985-definitions-extract.xml");
const REVIEW = loadXml("income-tax-act-2007-definitions-review-extract.xml");
const TAA_120C = loadXml("tax-administration-act-1994-section-120c-extract.xml");

const IN_THIS_ACT = "In this Act, unless the context requires otherwise,—";

async function definitions(xml: string): Promise<readonly DefinitionEntry[]> {
  const result = await readDefinitions(chunked(xml));
  expect(result.incomplete).toBe(false);
  return result.definitions;
}

const byHeadword = (defs: readonly DefinitionEntry[], headword: string) =>
  defs.filter((d) => d.headwords.includes(headword));

describe("definitions of the Income Tax Act 2007 (YA 1 and DD 11 extract)", () => {
  it("reads every definition paragraph, nested ones included, in document order", async () => {
    const defs = await definitions(YA1);
    expect(defs.map((d) => d.id)).toEqual([
      "DLM1513832",
      "DLM1513834",
      "DLM1513836",
      "LMS673633",
      "LMS199516",
      "DLM2533825",
      "DLM1520732",
      "LMS952045",
      "DLM3019638",
      "DLM1520830",
      "DLM1520836",
      "DLM1520898",
      "DLM1520900",
      "DLM2533840",
      "LMS851135",
      // The outer paragraph ends after the one nested in it, so it is complete second.
      "LMS93840",
      "LMS93841",
      "DLM5521032",
      "DLM1522493",
    ]);
  });

  it("renders a lettered definition whole, and stops at the next one", async () => {
    const defs = await definitions(YA1);
    const [close] = byHeadword(defs, "close company");
    expect(close).toMatchObject({
      id: "DLM1520898",
      headwords: ["close company"],
      qualifier: null,
      pointer: null,
      leadIn: IN_THIS_ACT,
      repealed: false,
      provision: { kind: "section", label: "YA 1", heading: "Definitions", id: "DLM1520575" },
    });
    expect(close?.text).toBe(
      [
        "close company—",
        "  (a) means, at any time, a company to which 1 of the following applies:",
        "    (i) at the time there are 5 or fewer natural persons or trustees the total of whose voting interests in the company is more than 50% (treating all natural persons associated at the time as 1 person); or",
        "    (ii) at the time a market value circumstance exists for the company and there are 5 or fewer natural persons or trustees the total of whose market value interests in the company is more than 50% (treating all natural persons associated at the time as 1 person); and",
        "  (b) [Repealed]",
        "  (c) does not include a special corporate entity",
      ].join("\n"),
    );
    const next = defs[defs.findIndex((d) => d.id === "DLM1520898") + 1];
    expect(next?.headwords).toEqual(["close of trading spot exchange rate"]);
    expect(next?.text.startsWith("close of trading spot exchange rate, for any foreign")).toBe(
      true,
    );
  });

  it("renders each definition as get_provision_text renders it within YA 1", async () => {
    const defs = await definitions(YA1);
    const ya1 = await readLegislation(chunked(YA1), { target: { section: "YA 1" } });
    const lines = String(ya1.text).split("\n");
    for (const d of defs.filter((e) => e.provision?.label === "YA 1")) {
      // A top-level definition starts at one indent within the section.
      const indented = d.text
        .split("\n")
        .map((line) => `  ${line}`)
        .join("\n");
      // Nested: compared through its parent. Creditor workout: its lettered paragraphs sit
      // after it in the source, so get_provision_text shows them at its own level, and
      // get_definition one level in, as part of it (see the test below).
      if (d.id === "LMS93840" || d.id === "DLM2533840") continue;
      expect(lines.join("\n"), String(d.id)).toContain(indented);
    }
  });

  it("keeps lettered paragraphs that sit after their definition in the source", async () => {
    const [workout] = byHeadword(await definitions(YA1), "creditor workout");
    expect(workout?.qualifier).toBe("in relation to a financial arrangement");
    expect(workout?.text.split("\n").map((line) => line.slice(0, 40))).toEqual([
      "creditor workout, in relation to a finan",
      "  (a) a compromise, as that term is defi",
      "  (b) a suspension in part of the repaym",
    ]);
  });

  it("gives a repeated headword once per paragraph, repealed ones marked", async () => {
    const defs = await definitions(YA1);
    expect(byHeadword(defs, "building").map((d) => [d.id, d.repealed, d.qualifier])).toEqual([
      ["LMS952045", false, "in subpart EE (Depreciation)"],
      ["DLM3019638", true, null],
    ]);
    expect(byHeadword(defs, "building")[1]?.text).toBe("[Repealed] building");
    // "building society" is its own headword, not a match for "building".
    expect(byHeadword(defs, "building society")).toHaveLength(1);
  });

  it("reads the lead-in of each provision, past an empty <text />", async () => {
    const defs = await definitions(YA1);
    expect(
      byHeadword(defs, "business premises").map((d) => [d.provision?.label, d.leadIn]),
    ).toEqual([
      ["DD 11", "In this subpart,—"],
      ["YA 1", IN_THIS_ACT],
    ]);
    // This one comes after the empty <text /> in YA 1.
    expect(byHeadword(defs, "arm's length amount")[0]?.leadIn).toBe(IN_THIS_ACT);
  });

  it("reads two headwords in one paragraph, but not a referenced term", async () => {
    const defs = await definitions(YA1);
    const [hedge] = byHeadword(defs, "hedge");
    expect(hedge?.headwords).toEqual(["hedge", "hedging"]);
    const [resident] = byHeadword(defs, "resident in New Zealand");
    expect(resident?.headwords).toEqual(["resident in New Zealand", "resident of New Zealand"]);
    expect(resident?.pointer?.words).toMatch(/^have the same meaning as New Zealand resident/u);
    expect(byHeadword(defs, "New Zealand resident")).toEqual([]);
  });

  it("gives a pointer as written, with its linked target", async () => {
    const defs = await definitions(YA1);
    expect(byHeadword(defs, "approved research provider")[0]?.pointer).toEqual({
      words: "is defined in section 3(1) of the Tax Administration Act 1994",
      references: [{ text: "section 3(1)", href: "DLM348353" }],
    });
    // A headword that is itself a list is read as one headword, as the XML marks it.
    expect(byHeadword(defs, "associated, associated person, person associated")).toHaveLength(1);
    expect(byHeadword(defs, "associated person")).toEqual([]);
  });

  it("reads a nested definition as its own, and within its parent", async () => {
    const defs = await definitions(YA1);
    const [outer] = byHeadword(defs, "employee share scheme");
    const [inner] = byHeadword(defs, "employee share scheme beneficiary");
    expect(inner).toMatchObject({
      leadIn: IN_THIS_ACT,
      text: "employee share scheme beneficiary is defined in section CE 7C (Meaning of employee share scheme beneficiary)",
      pointer: { references: [{ text: "section CE 7C", href: "LMS92766" }] },
    });
    expect(outer?.text).toBe(
      "employee share scheme is defined in section CE 7 (Meaning of employee share scheme)\n  employee share scheme beneficiary is defined in section CE 7C (Meaning of employee share scheme beneficiary)",
    );
  });
});

describe("opening words found in the review of #181 (real paragraphs)", () => {
  const byId = async (xml: string, id: string) => (await definitions(xml)).find((d) => d.id === id);

  it("reads a later headword joined by and, with a defining word of its own", async () => {
    // "fringe benefit tax means ... and FBT has the same meaning" (YA 1).
    expect(await byId(REVIEW, "DLM1521483")).toMatchObject({
      headwords: ["fringe benefit tax", "FBT"],
      qualifier: null,
      pointer: null,
    });
    // "interest paid to a taxpayer means ...; and interest paid and paid have corresponding
    // meanings" (Tax Administration Act s 120C(1)).
    expect(await byId(TAA_120C, "DLM355113")).toMatchObject({
      headwords: ["interest paid to a taxpayer", "interest paid", "paid"],
      qualifier: null,
      leadIn: "In this Part, unless the context otherwise requires,—",
    });
  });

  it('does not read terms after "the definitions of" as headwords', async () => {
    // "type, in subparts EC ... and FB ..., and in the definitions of class and herd livestock,
    // means ..."
    expect(await byId(REVIEW, "DLM1522901")).toMatchObject({
      headwords: ["type"],
      qualifier:
        "in subparts EC (Valuation of livestock) and FB (Transfers of relationship property), and in the definitions of class and herd livestock",
    });
  });

  it("does not cut a qualifier at an is or are that belongs to it", async () => {
    // After "where" with no comma since.
    expect((await byId(REVIEW, "DLM1516144"))?.qualifier).toBe(
      "in the definition of core acquisition price, in relation to a person and to an agreement for the sale and purchase of property or a specified option, where all or part of the consideration provided to the holder is property",
    );
    // Straight after "they".
    expect((await byId(REVIEW, "DLM1521497"))?.qualifier).toBe(
      "for a person and a KiwiSaver scheme or a complying superannuation fund of which they are a member",
    );
  });

  it("keeps a definition with no defining word whole in its qualifier (an edge case)", async () => {
    // "deductible output tax, in sections DB 2 ... and EE 54 ... the sum of the following
    // amounts": the Act has no "means", so the qualifier runs to the colon.
    expect((await byId(REVIEW, "DLM3654009"))?.qualifier).toBe(
      "in sections DB 2 (Goods and services tax) and EE 54 (Cost: GST) the sum of the following amounts, as applicable",
    );
  });

  it("gives every cross-reference in a pointer, in order", async () => {
    expect((await byId(REVIEW, "DLM1521491"))?.pointer).toEqual({
      words:
        "is defined in section MA 7 (Meaning of full-time earner for family scheme) for the purposes of subparts MA to MG and MZ (which relate to tax credits for families)",
      references: [
        { text: "section MA 7", href: "DLM1518419" },
        { text: "subparts MA to MG", href: "DLM1518406" },
        { text: "MZ", href: "DLM1518621" },
      ],
    });
  });

  it("reads only the marked word as the headword of a listed set of terms", async () => {
    // Only "estate" is a <def-term>; the other terms are in the qualifier.
    expect(await byId(REVIEW, "DLM1521239")).toMatchObject({
      headwords: ["estate"],
      qualifier:
        "in relation to land, interest in relation to land, estate or interest in land, estate in land, interest in land, and similar terms",
    });
  });
});

describe("references that are not definitions", () => {
  it("does not read a <def-term> outside a definition paragraph (BC 4, YC 20)", async () => {
    // YC 20(3) marks "excluded option" and "market value circumstance" with <def-term>, in a
    // local override of YA 1; BC 4 defines "net income" inside an operative provision.
    expect(await definitions(YC20)).toEqual([]);
  });

  it("leaves out definitions in amending provisions, quoted amendments and notes", async () => {
    const quoted = `<act><body><prov><label>1</label><prov.body><subprov><para><text>Section 2 is amended by inserting:</text><amend><quote.in quote="1"><def-para id="DLM9"><para><text><def-term>gadget</def-term> means a thing</text></para></def-para></quote.in></amend></para></subprov></prov.body></prov></body></act>`;
    expect(await definitions(quoted)).toEqual([]);
  });
});

describe("another Act: Goods and Services Tax Act 1985", () => {
  it("reads its definitions with their own lead-ins", async () => {
    const defs = await definitions(GST);
    expect(defs.map((d) => [d.headwords, d.provision?.label])).toEqual([
      [["going concern"], "2"],
      [["partnership", "partner"], "2"],
      [["registered person"], "2"],
      [["tax"], "2"],
      [["Taxation Review Authority", "Authority"], "2"],
      [["taxable income", "tax year", "taxpayer"], "20A"],
    ]);
    expect(defs[0]?.leadIn).toBe(
      "In this Act, other than in section 12, unless the context otherwise requires,—",
    );
    expect(defs[0]?.qualifier).toBe("in relation to a supplier and a recipient");
    expect(defs[5]).toMatchObject({
      leadIn: "For the purposes of this section,—",
      pointer: {
        words: "have the same meanings as in section YA 1 of the Income Tax Act 2007.",
        references: [{ text: "section YA 1", href: "DLM1520575" }],
      },
    });
  });
});

describe("edge cases", () => {
  const wrap = (inner: string): string =>
    `<act><body><prov id="DLM1"><label>1</label><heading>Definitions</heading><prov.body><subprov><para><text>In this Act,—</text>${inner}</para></subprov></prov.body></prov></body></act>`;

  it("handles a paragraph with no ID, no text, an unlinked reference, and no provision", async () => {
    const defs = await definitions(
      `<act><body><def-para><para><text><def-term>loose</def-term> is defined in <intref>section 9</intref></text></para></def-para><def-para/></body></act>`,
    );
    expect(defs).toEqual([
      {
        id: null,
        headwords: ["loose"],
        qualifier: null,
        pointer: {
          words: "is defined in section 9",
          references: [{ text: "section 9", href: null }],
        },
        leadIn: null,
        text: "loose is defined in section 9",
        repealed: false,
        provision: null,
      },
      {
        id: null,
        headwords: [],
        qualifier: null,
        pointer: null,
        leadIn: null,
        text: "",
        repealed: false,
        provision: null,
      },
    ]);
  });

  it("marks a definition inside a repealed part of a provision as repealed", async () => {
    const xml = wrap(
      `<label-para deletion-status="repealed"><para><def-para id="DLM2"><para><text><def-term>old</def-term> means x</text></para></def-para></para></label-para>`,
    );
    const [old] = await definitions(xml);
    expect(old).toMatchObject({ headwords: ["old"], repealed: true, text: "old means x" });
  });

  it("does not read a nested paragraph in a skipped note as a definition", async () => {
    const xml = wrap(
      `<def-para id="DLM2"><para><text><def-term>a</def-term> means b</text><editorial-note><def-para id="DLM3"><para><text><def-term>c</def-term> means d</text></para></def-para></editorial-note></para></def-para>`,
    );
    expect((await definitions(xml)).map((d) => [d.id, d.text])).toEqual([["DLM2", "a means b"]]);
  });

  it("ends trailing lettered paragraphs at the next element that is not one", async () => {
    const xml = wrap(
      `<def-para id="DLM2"><para><text><def-term>a</def-term> means—</text></para></def-para><label-para><label>a</label><para><text>one</text></para></label-para><text>Closing words.</text><def-para id="DLM3"><para><text><def-term>b</def-term> means c</text></para></def-para>`,
    );
    expect((await definitions(xml)).map((d) => d.text)).toEqual([
      "a means—\n  (a) one",
      "b means c",
    ]);
  });

  it("renders a nested definition exactly as it appears within its parent", async () => {
    // Quoted words, a graphic, a lettered paragraph and a table: every kind of write.
    const inner = `<def-para id="DLM3"><para><text><def-term>b</def-term> means <amend.in quote="1">c</amend.in> <graphic/></text><label-para><label>i</label><para><text>one</text></para></label-para><table><tgroup><tbody><row><entry>x</entry><entry>y</entry></row></tbody></tgroup></table></para></def-para>`;
    const xml = wrap(
      `<def-para id="DLM2"><para><text><def-term>a</def-term> means—</text>${inner}</para></def-para>`,
    );
    const [nested, outer] = await definitions(xml);
    expect(nested?.text).toBe("b means “c” [graphic omitted]\n  (i) one\n| x | y |");
    const indented = String(nested?.text)
      .split("\n")
      .map((line) => `  ${line}`)
      .join("\n");
    expect(outer?.text).toBe(`a means—\n${indented}`);
  });

  it("keeps what was read when the XML stops being readable part-way", async () => {
    const broken = `${wrap(`<def-para id="DLM2"><para><text><def-term>a</def-term> means b</text></para></def-para>`).slice(0, -40)}<<`;
    const result = await readDefinitions(chunked(broken));
    expect(result.incomplete).toBe(true);
    expect(result.definitions.map((d) => d.text)).toEqual(["a means b"]);
  });

  it("still refuses XML that is unreadable before any definition", async () => {
    await expect(readDefinitions(chunked("<act><<"))).rejects.toBeInstanceOf(ApiError);
  });

  it("reads a document whose root is a <text>", async () => {
    expect(await definitions("<text>words</text>")).toEqual([]);
  });
});
