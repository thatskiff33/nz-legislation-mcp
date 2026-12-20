/**
 * Reading a definition paragraph's opening words (issue #181).
 *
 * In PCO XML each definition is a `<def-para>`. Its headword is the first `<def-term>` in the
 * paragraph's first `<text>`. `<def-term>` also marks references to other definitions ("in the
 * definition of tax"), so only the headword, and any further terms joined to it by nothing but
 * "and", "or" or a comma ("associated person or person associated"), count as headwords. The
 * words after the headwords are returned as written: a qualifier ("in subpart EE"), and a pointer
 * ("is defined in section CE 7"). Nothing is interpreted or followed.
 */
import { CONTROL, INVISIBLE } from "./slice.js";

/** A `<def-term>` or a cross-reference in the opening text: where it starts and ends in `raw`. */
interface Span {
  readonly start: number;
  readonly end: number;
}

/** A cross-reference (`<intref>` or `<extref>`) and the ID in its `href`, as the XML gives it. */
interface RefSpan extends Span {
  readonly href: string | null;
}

/** The first `<text>` of a definition paragraph: its raw characters, terms and references. */
export interface Opening {
  readonly raw: string;
  readonly terms: readonly Span[];
  readonly refs: readonly RefSpan[];
}

/** A pointer to a definition elsewhere, as written, with the cross-references in its words. */
export interface Pointer {
  /** The words from "is defined in" (or similar) to the end of the opening text. */
  readonly words: string;
  readonly references: readonly { readonly text: string; readonly href: string | null }[];
}

export interface OpeningWords {
  readonly headwords: readonly string[];
  /** Words between the headwords and the defining word ("means", "is defined in"), if any. */
  readonly qualifier: string | null;
  readonly pointer: Pointer | null;
}

/** Words as written, with control and invisible characters dropped and spacing normalised. */
export function asWritten(text: string): string {
  return text.replace(CONTROL, "").replace(INVISIBLE, "").replace(/\s+/gu, " ").trim();
}

/**
 * The form a term is matched in: case and spacing only. Hyphens, apostrophes and macrons are
 * kept, so "employee's" (straight apostrophe) and "employee’s" (curly) are different terms.
 */
export function normaliseTerm(term: string): string {
  return asWritten(term).toLowerCase();
}

/** What may stand between two headwords of one paragraph: a comma, "and" or "or". */
const JOINER = /^\s*(?:,|,?\s*(?:and|or))\s*$/u;

/**
 * The word that starts a definition's body, outside parentheses: the words before it are the
 * qualifier. "is" and "are" count too ("nominal shares are shares held ..."), except where they
 * belong to the qualifier: straight after "that", "who", "which", "they" or "it" ("for a company
 * that is part of a consolidated group", "of which they are a member"), or after "where", "if" or
 * "when" with no comma since ("where all or part of the consideration ... is property"). The
 * stronger words ("means", "includes") then start the body. Checked against the definitions of
 * three Acts (docs/api-notes.md).
 */
const DEFINING =
  /\b(?:means|mean|includes|include|does not include|do not include|has the|have the|has a meaning|have a meaning|has a corresponding|have a corresponding|refers to)\b|(?<!\b(?:that|who|which|they|it)\s+)(?<!\b(?:where|if|when)\b[^,]*)\b(?:is|are)\b|[—:]/u;

/** A defining word that points to a definition elsewhere instead of giving one. */
const POINTER =
  /^(?:(?:is|are) defined in|(?:has|have) the (?:same )?meanings? (?:given|as|set out))\b/u;

/**
 * The text before a later chain of terms that is a headword of its own: it follows "and" (at the
 * start, or after a comma, semicolon or space), but not within "the definition(s) of ...", up to
 * the next comma or semicolon, which marks a reference ("in the definitions of class and herd
 * livestock, means").
 */
const LATER_BEFORE = /(?:^|[;,]|\s)\s*and\s*$/u;
const LATER_REFERENCE = /\bdefinitions? of\b[^,;]*$/u;
/** The text after such a chain: a defining word comes next. */
const LATER_AFTER =
  /^\s*,?\s*(?:means|includes|has the|have the|has a corresponding|have corresponding|have a corresponding|is defined|are defined)\b/u;

/** Terms joined by nothing but a comma, "and" or "or": where the chain starts and ends. */
interface Chain extends Span {
  readonly terms: readonly Span[];
}

/** The paragraph's terms in chains. */
function chainsOf(raw: string, terms: readonly Span[]): Chain[] {
  const chains: Chain[] = [];
  for (const term of terms) {
    const chain = chains.at(-1);
    if (chain !== undefined && JOINER.test(raw.slice(chain.end, term.start))) {
      chains[chains.length - 1] = {
        start: chain.start,
        end: term.end,
        terms: [...chain.terms, term],
      };
    } else {
      chains.push({ start: term.start, end: term.end, terms: [term] });
    }
  }
  return chains;
}

/** Whether a later chain of terms defines a term of its own (see LATER_BEFORE). */
function definesLater(raw: string, chain: Chain): boolean {
  const before = raw.slice(0, chain.start);
  return (
    LATER_BEFORE.test(before) &&
    !LATER_REFERENCE.test(before) &&
    LATER_AFTER.test(raw.slice(chain.end))
  );
}

/** `text` with everything inside parentheses blanked out, so its length is unchanged. */
export function outsideParentheses(text: string): string {
  let depth = 0;
  let out = "";
  for (const char of text) {
    if (char === "(") depth += 1;
    const blank = depth > 0;
    if (char === ")" && depth > 0) depth -= 1;
    out += blank ? " ".repeat(char.length) : char;
  }
  return out;
}

/** Reads the headwords, qualifier and pointer from a definition's opening text. */
export function openingWords(opening: Opening): OpeningWords {
  const { raw, terms, refs } = opening;
  const chains = chainsOf(raw, terms);
  const [first, ...later] = chains;
  if (first === undefined) return { headwords: [], qualifier: null, pointer: null };
  // Later chains that define a term of their own ("..., and paid means ...").
  const heads = [
    ...first.terms,
    ...later.filter((chain) => definesLater(raw, chain)).flatMap((chain) => chain.terms),
  ];
  // A <def-term> can take in the comma after it ("legal life," in section EE 67): it is dropped.
  const headwords = heads.map((h) => asWritten(raw.slice(h.start, h.end)).replace(/[\s,]+$/u, ""));
  const afterStart = first.end;
  const after = raw.slice(afterStart);
  const found = DEFINING.exec(outsideParentheses(after));
  const cut = found?.index ?? after.length;
  const qualifier = asWritten(after.slice(0, cut)).replace(/^[\s,]+|[\s,]+$/gu, "");
  const rest = asWritten(after.slice(cut));
  const pointer = POINTER.test(rest)
    ? {
        words: rest,
        references: refs
          .filter((ref) => ref.start >= afterStart + cut)
          .map((ref) => ({ text: asWritten(raw.slice(ref.start, ref.end)), href: ref.href })),
      }
    : null;
  return { headwords, qualifier: qualifier === "" ? null : qualifier, pointer };
}
