// Reading a definition's opening words: headwords, qualifier and pointer (issue #181).
import { describe, expect, it } from "vitest";
import {
  asWritten,
  normaliseTerm,
  openingWords,
  type Opening,
} from "../../src/text/definitions.js";

/**
 * An opening built from pieces: [text] is plain text, {term} a <def-term>, and <ref|href> a
 * cross-reference with that href ("-" for none).
 */
function opening(...pieces: string[]): Opening {
  let raw = "";
  const terms: { start: number; end: number }[] = [];
  const refs: { start: number; end: number; href: string | null }[] = [];
  for (const piece of pieces) {
    const start = raw.length;
    const term = /^\{(.*)\}$/u.exec(piece);
    const ref = /^<(.*)\|(.*)>$/u.exec(piece);
    if (term !== null) {
      raw += String(term[1]);
      terms.push({ start, end: raw.length });
    } else if (ref !== null) {
      raw += String(ref[1]);
      refs.push({ start, end: raw.length, href: ref[2] === "-" ? null : String(ref[2]) });
    } else {
      raw += piece;
    }
  }
  return { raw, terms, refs };
}

describe("headwords", () => {
  it("is the first term of the opening text", () => {
    expect(openingWords(opening("{close company}", "—"))).toEqual({
      headwords: ["close company"],
      qualifier: null,
      pointer: null,
    });
  });

  it("joins terms separated only by and, or or a comma", () => {
    const joined = [
      ["{hedge}", " and ", "{hedging}", " mean ..."],
      ["{associated person}", " or ", "{person associated}", " does not include ..."],
      ["{taxable income}", ", ", "{tax year}", " and ", "{taxpayer}", " have the same meanings"],
      ["{a}", ", and ", "{b}", " mean"],
      ["{a}", ", or ", "{b}", " mean"],
    ];
    expect(joined.map((pieces) => openingWords(opening(...pieces)).headwords)).toEqual([
      ["hedge", "hedging"],
      ["associated person", "person associated"],
      ["taxable income", "tax year", "taxpayer"],
      ["a", "b"],
      ["a", "b"],
    ]);
  });

  it("stops at a term that is a reference, not a headword", () => {
    // From the Income Tax Act 2007: "forward contract, in the definitions of holder and ...".
    const words = openingWords(
      opening(
        "{forward contract}",
        ", in the definitions of ",
        "{holder}",
        " and ",
        "{implementation date}",
        ", includes ...",
      ),
    );
    expect(words.headwords).toEqual(["forward contract"]);
    expect(words.qualifier).toBe("in the definitions of holder and implementation date");
  });

  it("reads a later headword with a defining word of its own, after and", () => {
    // From the Income Tax Act 2007: "fringe benefit tax means ... and FBT has the same meaning".
    const later = [
      ["{fringe benefit tax}", " means x, and ", "{FBT}", " has the same meaning"],
      ["{a}", " means x; and ", "{b}", " and ", "{c}", " have corresponding meanings"],
      ["{a}", " means x and ", "{b}", ", includes y"],
      ["{a}", " means x and ", "{b}", " is defined in y"],
    ];
    expect(later.map((pieces) => openingWords(opening(...pieces)).headwords)).toEqual([
      ["fringe benefit tax", "FBT"],
      ["a", "b", "c"],
      ["a", "b"],
      ["a", "b"],
    ]);
    // The qualifier and pointer come from the first headword.
    expect(openingWords(opening("{a}", ", for y, means x and ", "{b}", " means z"))).toEqual({
      headwords: ["a", "b"],
      qualifier: "for y",
      pointer: null,
    });
  });

  it("does not read a later term as a headword without and before it and a defining word after", () => {
    const not = [
      // No defining word after it.
      ["{a}", " means x and ", "{b}", " y"],
      // Not after "and".
      ["{a}", " means x, or ", "{b}", " means y"],
      ["{a}", " means the ", "{b}", " means y"],
      // Within "the definitions of ..." (a reference).
      ["{type}", ", in the definitions of ", "{class}", " as amended and ", "{herd}", ", means"],
      ["{type}", ", in the definition of ", "{class}", " and ", "{herd}", ", means"],
    ];
    expect(not.map((pieces) => openingWords(opening(...pieces)).headwords)).toEqual([
      ["a"],
      ["a"],
      ["a"],
      ["type"],
      ["type"],
    ]);
  });

  it("drops a comma the term takes in", () => {
    // From the Income Tax Act 2007, section EE 67: "<def-term>legal life,</def-term>—".
    expect(openingWords(opening("{legal life,}", "—"))).toEqual({
      headwords: ["legal life"],
      qualifier: null,
      pointer: null,
    });
  });

  it("is empty when the opening text has no term", () => {
    expect(openingWords(opening("residential portfolio—"))).toEqual({
      headwords: [],
      qualifier: null,
      pointer: null,
    });
  });
});

describe("qualifier", () => {
  it("is the words between the headword and the defining word, as written", () => {
    const cases = [
      ["{business premises}", ", for subpart DD (Entertainment expenditure),—"],
      ["{distant workplace}", ", for an employee, means ..."],
      ["{child}", " in subparts MA to MG and MZ (which relate to tax credits for families), means"],
      ["{nominal shares}", " are shares held by ..."],
      ["{linked trustee}", ", for a person, is a trustee ..."],
      ["{tax}", " means goods and services tax"],
      ["{x}", ", for a company that is part of a group, means"],
      ["{x}", ", for a person who is resident, means"],
      ["{x}", " in sections CB 7 (Disposal: land) and CB 11, includes"],
      ["{x}", ", in relation to land, and similar terms"],
    ];
    expect(cases.map((pieces) => openingWords(opening(...pieces)).qualifier)).toEqual([
      "for subpart DD (Entertainment expenditure)",
      "for an employee",
      "in subparts MA to MG and MZ (which relate to tax credits for families)",
      null,
      "for a person",
      null,
      "for a company that is part of a group",
      "for a person who is resident",
      "in sections CB 7 (Disposal: land) and CB 11",
      "in relation to land, and similar terms",
    ]);
  });
});

describe("pointer", () => {
  it("gives the words from the pointer on, with the cross-references in them", () => {
    const words = openingWords(
      opening(
        "{employee share scheme}",
        " is defined in ",
        "<section CE 7|DLM1512798>",
        " (Meaning of employee share scheme)",
      ),
    );
    expect(words.pointer).toEqual({
      words: "is defined in section CE 7 (Meaning of employee share scheme)",
      references: [{ text: "section CE 7", href: "DLM1512798" }],
    });
  });

  it("leaves out references before the pointer, and keeps a target with no href", () => {
    const words = openingWords(
      opening(
        "{x}",
        ", for ",
        "<section 1|DLM1>",
        ", has the meaning given in ",
        "<section 2|->",
        " and ",
        "<section 3|DLM3>",
      ),
    );
    expect(words.qualifier).toBe("for section 1");
    expect(words.pointer?.references).toEqual([
      { text: "section 2", href: null },
      { text: "section 3", href: "DLM3" },
    ]);
  });

  it("recognises the pointer forms, and nothing else", () => {
    const forms = [
      "is defined in section 3",
      "are defined in sections YB 1 to YB 16",
      "has the meaning given by section 2(1)",
      "has the meaning given to it in section 4",
      "has the same meaning as in section YA 1",
      "have the same meanings as in section YA 1",
      "have the meanings set out in the Partnership Law Act 2019",
      "means a person who is defined in section 3",
      "includes anything that has the meaning given in section 3",
    ];
    expect(forms.map((rest) => openingWords(opening("{x}", ` ${rest}`)).pointer !== null)).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});

describe("matching form", () => {
  it("ignores case and spacing only", () => {
    expect(normaliseTerm("  Close\n  COMPANY ")).toBe("close company");
    expect(normaliseTerm("employee’s")).not.toBe(normaliseTerm("employee's"));
    expect(normaliseTerm("Māori authority")).not.toBe(normaliseTerm("Maori authority"));
    expect(normaliseTerm("work-related vehicle")).not.toBe(normaliseTerm("work related vehicle"));
  });

  it("drops control and invisible characters from words as written", () => {
    expect(asWritten("a\u0007\u200Bb  c\uFEFF")).toBe("ab c");
  });
});
