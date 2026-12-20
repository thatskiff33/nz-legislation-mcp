/**
 * Streaming reader for PCO legislation XML.
 *
 * Builds a light outline (parts, subparts, cross-headings, sections, schedules) and, when asked,
 * renders a provision or schedule as plain text. It never builds a full DOM, and it stops
 * reading once it has what it needs (unless a full outline is wanted).
 *
 * Fidelity rules (checked against the full GST Act 1985 and Income Tax Act 2007):
 *  - quoted statutory words (amend.in / quote.in with quote="1") are kept, in quotation marks;
 *  - repealed elements (deletion-status="repealed") are marked "[Repealed]";
 *  - labels of subsections, paragraphs, list items and formula variables lead their own line;
 *  - amending-Act skeletons, quoted amendments and schedule amendment tables are not part of
 *    the outline, so they can never be returned as if they were sections of this Act;
 *  - editorial aids, comparison notes and table summaries are not rendered; amendment history
 *    only on request.
 *
 * Safety: `sax` in strict mode does not expand DTD-declared or external entities, and PCO XML has
 * no DOCTYPE. Rendered text is whitespace-normalised and control characters are dropped.
 */
import sax from "sax";
import { xmlErrors } from "../api/errors.js";
import { asWritten, openingWords, type Pointer } from "./definitions.js";
import { CONTROL, INVISIBLE, safeCut, wellFormed } from "./slice.js";

type OutlineKind = "part" | "subpart" | "crosshead" | "section" | "schedule";

/** An enclosing part or subpart: its kind matters, because subpart numbers restart in each part. */
export interface Enclosing {
  readonly kind: "part" | "subpart";
  readonly label: string;
}

export interface OutlineEntry {
  readonly kind: OutlineKind;
  label: string;
  heading: string;
  readonly id: string | null;
  /** True if marked repealed in the XML (deletion-status="repealed"). */
  readonly repealed: boolean;
  /** Number of enclosing parts/subparts. */
  readonly depth: number;
  /** Label of the schedule this entry is in, or null for the body. */
  readonly schedule: string | null;
  /** The enclosing parts and subparts, outermost first (shared, do not mutate). */
  readonly within: readonly Enclosing[];
}

/** What to render, by label. A section is matched in the body unless `schedule` is given. */
interface LabelTarget {
  /** Section label (e.g. "CA 1", "13"); omit (with `schedule`) to render a whole schedule. */
  readonly section?: string | undefined;
  /** Schedule label (e.g. "1"); "" matches an unnumbered schedule. */
  readonly schedule?: string | undefined;
  /** Only match inside this Part (label). */
  readonly part?: string | undefined;
  /** Only match inside this Subpart (label); with `part`, the subpart of that part. */
  readonly subpart?: string | undefined;
}

/**
 * What to render, by the element's `id` (a DLM or LMS ID). It selects one whole provision,
 * schedule, part or subpart: the element whose `id` is exactly this. Subsections and paragraphs
 * carried no ID in the Acts checked, and a cross-heading has no text of its own, so neither can
 * be selected.
 */
interface IdTarget {
  readonly id: string;
}

export type Target = LabelTarget | IdTarget;

export interface ReadOptions {
  readonly target?: Target | undefined;
  /** Keep reading to the end to build the full outline. */
  readonly fullOutline?: boolean;
  /** Include amendment history notes in rendered text. */
  readonly includeHistory?: boolean;
}

/** An outline entry that can be rendered: anything but a cross-heading. */
export type MatchedEntry = OutlineEntry & {
  readonly kind: Exclude<OutlineKind, "crosshead">;
};

export interface Match {
  readonly entry: MatchedEntry;
  readonly text: string;
}

/** One definition paragraph (`<def-para>`), read whole by {@link readDefinitions}. */
export interface DefinitionEntry {
  /** The paragraph's own `id`, as the XML gives it. */
  readonly id: string | null;
  /** Its headwords (usually one), as written. Empty if its first text has no `<def-term>`. */
  readonly headwords: readonly string[];
  readonly qualifier: string | null;
  readonly pointer: Pointer | null;
  /** The text that leads in to the paragraph, e.g. "In this Act, unless the context ...". */
  readonly leadIn: string | null;
  /** The paragraph rendered as get_provision_text renders it inside its provision. */
  readonly text: string;
  /** True if the paragraph, or anything it sits in, is marked repealed. */
  readonly repealed: boolean;
  /** The provision (or schedule, part or subpart) it sits in, or null if none. */
  readonly provision: MatchedEntry | null;
}

/**
 * Where a defined term's definition is (issue #182): the definition paragraph that holds it, and
 * the provision (or schedule, part or subpart) that holds it, by their `id`s as the XML gives them.
 */
export interface TermTarget {
  /** The innermost definition paragraph holding the element, or null if it is in none. */
  readonly definitionId: string | null;
  readonly provisionId: string | null;
}

export interface DefinitionsResult {
  readonly title: string;
  readonly definitions: readonly DefinitionEntry[];
  /**
   * Every `<def-term>` and `<def-para>` of this Act that has an `id`, by that `id`: the elements
   * the lists of defined terms link to.
   */
  readonly targets: ReadonlyMap<string, TermTarget>;
  /** True if the XML stopped being readable part-way; what was read before then is kept. */
  readonly incomplete: boolean;
}

/** One entry of a list of defined terms (`<ird.aids><term.list><term href>`), as written. */
export interface TermLink {
  readonly term: string;
  /** The `href`, as the XML gives it: the ID of the element where the term is defined. */
  readonly href: string | null;
}

/** The lists of defined terms in a rendered provision, de-duplicated and capped. */
export interface TermLinks {
  readonly links: readonly TermLink[];
  /** True if more distinct terms were listed than the cap. */
  readonly truncated: boolean;
}

/**
 * Most distinct terms kept from the lists of one rendered provision. The longest list in the
 * Income Tax Act 2007 (as at 2026-09-04) has 61 terms; a whole part, chosen by ID, holds the lists
 * of all its provisions.
 */
export const MAX_TERM_LINKS = 200;

export interface ReadResult {
  readonly title: string;
  readonly outline: readonly OutlineEntry[];
  /** Every match found, in document order (more than one means the label is duplicated). */
  readonly matches: readonly Match[];
  /** The preferred match: the first that is not repealed, else the first. Null if none. */
  readonly found: MatchedEntry | null;
  readonly text: string | null;
  /** The lists of defined terms in the preferred match (empty if none). */
  readonly terms: TermLinks;
  /** True if the XML stopped being readable part-way; what was matched before then is kept. */
  readonly incomplete: boolean;
}

/**
 * Normalises a label for comparison: case, spacing, a trailing dot, and a prefix word such as
 * "section", "clause", "schedule", "sch" or "s" ("s 13", "s13", "section CB 6"). Two-letter
 * abbreviations such as "cl" and "ss" are not stripped, because they are real labels in some
 * Acts (e.g. "CL 1" in the Income Tax Act 2007).
 *
 * @internal Exported for tests.
 */
export function normaliseLabel(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .replace(/\.$/u, "")
    .replace(/^(?:sections?|clauses?|schedule|sch|s)(?:\.?\s+|(?=\d))/u, "");
}

/** Normalises a part/subpart label, accepting forms like "Part C" or "subpart CB". */
export function normalisePartLabel(label: string): string {
  return normaliseLabel(label.trim().replace(/^(?:sub)?part\s+/iu, ""));
}

/**
 * True if `within` (outermost first) is inside the given Part and/or Subpart. A Part matches only
 * parts and a Subpart only subparts; with both, the subpart must be inside that part. Either may be
 * written "2" or "Part 2" / "Subpart 2".
 */
export function isWithin(
  within: readonly Enclosing[],
  part: string | undefined,
  subpart: string | undefined,
): boolean {
  const wantPart = part === undefined ? undefined : normalisePartLabel(part);
  const partAt =
    wantPart === undefined
      ? -1
      : within.findIndex((w) => w.kind === "part" && normalisePartLabel(w.label) === wantPart);
  if (wantPart !== undefined && partAt < 0) return false;
  if (subpart === undefined) return true;
  const wantSubpart = normalisePartLabel(subpart);
  return within.some(
    (w, i) => i > partAt && w.kind === "subpart" && normalisePartLabel(w.label) === wantSubpart,
  );
}

const OUTLINE_ELEMENTS: Readonly<Partial<Record<string, OutlineKind>>> = {
  part: "part",
  subpart: "subpart",
  crosshead: "crosshead",
  "ird-crosshead": "crosshead",
  prov: "section",
  head1: "part",
  schedule: "schedule",
};

/** Subtrees whose provisions are not provisions of this Act (amending Acts, quoted amendments). */
const NOT_THIS_ACT = new Set([
  "end",
  "skeletons",
  "amend",
  "quote.in",
  "schedule.amendments",
  "schedule.amendments.group",
  "notes",
  "history",
]);

/** Inline elements whose quote="1" means "show these words in quotation marks". */
const INLINE_QUOTES = new Set(["amend.in", "quote.in"]);

/** Subtrees never rendered: editorial aids, comparison notes, table summaries, metadata. */
const ALWAYS_SKIP = new Set([
  "ird.aids",
  "cf",
  "skeletons",
  "end",
  "summary",
  "contents",
  "editorial-note",
]);
/** Amendment history: rendered only on request. */
const HISTORY = new Set(["notes", "history"]);
/** Elements that start a new line. */
const BLOCKS = new Set([
  "subprov",
  "label-para",
  "def-para",
  "para",
  "subprov.crosshead",
  "label-para.crosshead",
  "crosshead",
  "ird-crosshead",
  "row",
  "heading",
  "table",
  "history-note",
  "conv.body",
  "conv.end",
  "signature-block",
  "sig.para",
  "eqn-line",
  "proviso",
  "example",
  "follow-text",
  "item",
  "variable-def",
  "head1",
  "head2",
  "head3",
  "head4",
  "head5",
  "part",
  "subpart",
]);
/** Elements whose own <label> leads their line as "(1) ". */
const BRACKET_LABEL_PARENTS = new Set(["subprov", "label-para"]);
/** Elements whose own <label> (or <variable>) leads their line as plain text, e.g. "2 ", "a ". */
const PLAIN_LABEL_PARENTS = new Set(["item", "variable-def"]);
/** Elements whose heading continues the label on the same line. */
const HEADER_PARENTS = new Set(["prov", "schedule", "head1", "part", "subpart"]);
/** Elements whose first child is a label, so "[Repealed]" follows the label. */
const LABELLED = new Set([
  "prov",
  "subprov",
  "label-para",
  "schedule",
  "part",
  "subpart",
  "head1",
  "item",
]);

/** Punctuation that ends or continues the current line rather than starting new words. */
const CLOSING_PUNCTUATION = /^[.,;:!?)\]}”’–—-]/u;

/** Upper bound on rendered characters for a single provision or schedule. */
const MAX_RENDERED_CHARS = 2_000_000;
/** Upper bound on matches collected for a duplicated label. */
const MAX_MATCHES = 25;

/**
 * "Part " or "Subpart " before a bare part or subpart label ("2", "CB"); nothing if the label is
 * empty or already carries the word.
 */
function partWord(kind: "part" | "subpart", label: string): string {
  if (label === "" || /^(?:sub)?part\b/iu.test(label)) return "";
  return kind === "part" ? "Part " : "Subpart ";
}

/** Accumulates rendered text as indented lines. */
class TextWriter {
  readonly #lines: string[] = [];
  #current = "";
  #indent = 0;
  #chars = 0;
  /** True when the current line holds only a label prefix so far. */
  #onlyLabel = false;
  /** Indent of a line break that the next real words should start with (see breakBeforeText). */
  #pending: number | undefined;

  get truncated(): boolean {
    return this.#chars + this.#current.length > MAX_RENDERED_CHARS;
  }

  get onlyLabel(): boolean {
    return this.#onlyLabel;
  }

  newline(indent: number): void {
    this.#pending = undefined;
    this.#flush();
    this.#indent = Math.max(0, indent);
  }

  /**
   * After a block closes, words that follow it (closing words after a list, text after a
   * signature line) start a new line at `indent`. The break is applied lazily, only if real
   * words follow, so punctuation that belongs to the block's line is not stranded.
   */
  breakBeforeText(indent: number): void {
    this.#pending = indent;
  }

  /**
   * Writes punctuation that ends the current line, such as a closing quotation mark or a table
   * cell separator. It cancels any pending break: what follows continues this line.
   */
  append(text: string): void {
    this.#pending = undefined;
    this.write(text);
  }

  /** Writes a marker on the current line, leaving any pending break for the words after it. */
  mark(text: string): void {
    const pending = this.#pending;
    this.#pending = undefined;
    this.write(text);
    this.#pending = pending;
  }

  write(text: string): void {
    if (this.truncated) return;
    const clean = text.replace(CONTROL, "").replace(INVISIBLE, "").replace(/\s+/gu, " ");
    const first = clean.trimStart().charAt(0);
    if (this.#pending !== undefined && first !== "") {
      if (!CLOSING_PUNCTUATION.test(first)) {
        // Words, or an opening quotation mark or bracket, start the new line.
        this.newline(this.#pending);
      } else if (/[\p{L}\p{N}]/u.test(clean)) {
        // "; and" or ", or": punctuation that continues this line, with words after it.
        this.#pending = undefined;
      }
      // Bare closing punctuation (".") stays on this line and the break stays pending.
    }
    if (clean.trim() !== "") this.#onlyLabel = false;
    if (this.#current === "") this.#current = clean.trimStart();
    else if (this.#current.endsWith(" ") && clean.startsWith(" ")) this.#current += clean.slice(1);
    else this.#current += clean;
    // Enforce the cap inside a line too: one huge text node must not grow without bound.
    const room = MAX_RENDERED_CHARS + 1 - this.#chars;
    if (this.#current.length > room) {
      this.#current = this.#current.slice(0, safeCut(this.#current, Math.max(0, room)));
    }
  }

  /** Writes a label prefix such as "(1) "; the next paragraph continues on this line. */
  label(text: string): void {
    this.write(text);
    this.#onlyLabel = true;
  }

  #flush(): void {
    const line = this.#current.trim();
    this.#current = "";
    this.#onlyLabel = false;
    // Skip empty lines, including table rows with no content ("|").
    if (line === "" || line === "|") return;
    const rendered = `${"  ".repeat(this.#indent)}${line}`;
    this.#lines.push(rendered);
    this.#chars += rendered.length + 1;
  }

  finish(): string {
    this.#flush();
    // Repaired here, on the whole text, because the parser can split a valid pair across two
    // text events; per-event repair would corrupt it.
    const text = wellFormed(this.#lines.join("\n"));
    return this.truncated
      ? `${text.slice(0, safeCut(text, MAX_RENDERED_CHARS))}\n[Text truncated: this provision exceeds the rendering limit.]`
      : text;
  }
}

/** What the rendering rules write to: a {@link TextWriter}, or a {@link Tee} of two. */
type Writer = Pick<
  TextWriter,
  "onlyLabel" | "newline" | "breakBeforeText" | "append" | "mark" | "write" | "label"
>;

/**
 * Writes everything to two writers: the enclosing definition's, and a definition nested inside
 * it, whose lines start `base` levels less indented. Each nested definition is then rendered
 * exactly as it is within the enclosing one.
 */
class Tee implements Writer {
  constructor(
    private readonly outer: Writer,
    private readonly inner: TextWriter,
    private readonly base: number,
  ) {}

  get onlyLabel(): boolean {
    return this.outer.onlyLabel;
  }

  newline(indent: number): void {
    this.outer.newline(indent);
    this.inner.newline(indent - this.base);
  }

  breakBeforeText(indent: number): void {
    this.outer.breakBeforeText(indent);
    this.inner.breakBeforeText(indent - this.base);
  }

  append(text: string): void {
    this.outer.append(text);
    this.inner.append(text);
  }

  mark(text: string): void {
    this.outer.mark(text);
    this.inner.mark(text);
  }

  write(text: string): void {
    this.outer.write(text);
    this.inner.write(text);
  }

  label(text: string): void {
    this.outer.label(text);
    this.inner.label(text);
  }
}

/** A definition paragraph being read (definitions mode only). */
interface DefinitionDraft {
  readonly depth: number;
  readonly id: string | null;
  readonly repealed: boolean;
  readonly provision: MatchedEntry | null;
  readonly leadIn: string | null;
  /** This paragraph's own writer. */
  readonly writer: TextWriter;
  /** For a nested paragraph, the writer to go back to when it ends; null for the outermost. */
  readonly previous: { readonly capture: DefinitionCapture; readonly writer: Writer } | null;
  /** The paragraph's first `<text>`, once it opens. */
  opening: {
    readonly depth: number;
    raw: string;
    /** Terms and cross-references, by where they start; `end` is -1 until they close. */
    readonly terms: { start: number; end: number; readonly depth: number }[];
    readonly refs: {
      start: number;
      end: number;
      readonly href: string | null;
      readonly depth: number;
    }[];
    closed: boolean;
  } | null;
}

/** The outermost definition paragraph being rendered, and the writer its text goes to. */
interface DefinitionCapture {
  readonly depth: number;
  writer: Writer;
  /** The outermost paragraph's lead-in, which a nested paragraph shares. */
  readonly leadIn: string | null;
}

interface Capture {
  readonly entry: MatchedEntry;
  readonly depth: number;
  /** True once the element is known to be the target: by its label, or from the start by its ID. */
  confirmed: boolean;
  /** True once the element's own label has been read (a second label is not a header). */
  labelSeen: boolean;
  readonly writer: TextWriter;
  /** Whether "[Repealed]" still needs writing for the captured element itself. */
  repealedPending: boolean;
  /** The lists of defined terms in the element, as read so far (de-duplicated). */
  readonly links: TermLink[];
  /** Keys of the links kept, for de-duplication. */
  readonly seen: Set<string>;
  truncated: boolean;
}

const NO_TERMS: TermLinks = { links: [], truncated: false };

/** Reads legislation XML from `chunks`. */
export async function readLegislation(
  chunks: AsyncIterable<string>,
  options: ReadOptions = {},
): Promise<ReadResult> {
  return readDocument(chunks, options, undefined);
}

/**
 * Reads every definition paragraph (`<def-para>`) of this Act, to the end of the document,
 * rendering each with the same rules as {@link readLegislation}. Paragraphs in amending
 * provisions, quoted amendments and notes are not this Act's, so they are left out, as they are
 * from the outline.
 */
export async function readDefinitions(chunks: AsyncIterable<string>): Promise<DefinitionsResult> {
  const definitions: DefinitionEntry[] = [];
  const targets = new Map<string, TermTarget>();
  const doc = await readDocument(chunks, { fullOutline: true }, { definitions, targets });
  return { title: doc.title, definitions, targets, incomplete: doc.incomplete };
}

/** {@link readLegislation}, and, given lists to fill, {@link readDefinitions}. */
async function readDocument(
  chunks: AsyncIterable<string>,
  options: ReadOptions,
  sinks: { definitions: DefinitionEntry[]; targets: Map<string, TermTarget> } | undefined,
): Promise<ReadResult> {
  const definitions = sinks?.definitions;
  const parser = sax.parser(true, { trim: false, normalize: false });
  const outline: OutlineEntry[] = [];
  /** Element names currently open. */
  const names: string[] = [];
  /** Outline entry owned by each open element (null if none). */
  const owners: (OutlineEntry | null)[] = [];
  /** Text to write when each open element closes (closing quotation marks). */
  const closers: string[] = [];
  /** Whether each open element is repealed. */
  const repealedFlags: boolean[] = [];
  /** Open parts/subparts (labels filled in when their label closes). */
  const within: Enclosing[] = [];
  let withinSnapshot: readonly Enclosing[] = [];
  let withinDirty = false;
  /** Labels of open schedules. */
  const schedules: string[] = [];

  const target = options.target;
  const wantId = target !== undefined && "id" in target ? target.id : undefined;
  const byLabel = target === undefined || "id" in target ? undefined : target;
  const wantSection = byLabel?.section === undefined ? undefined : normaliseLabel(byLabel.section);
  const wantSchedule =
    byLabel?.schedule === undefined ? undefined : normaliseLabel(byLabel.schedule);
  const scoped = byLabel?.part !== undefined || byLabel?.subpart !== undefined;
  const hasLabelTarget = wantSection !== undefined || wantSchedule !== undefined;
  const includeHistory = options.includeHistory === true;

  let title = "";
  let titleDepth = -1;
  /** Depth of the outermost open element that is not part of this Act (-1 if none). */
  let notThisActDepth = -1;
  /** Where label/heading/crosshead text is being collected, and from which depth. */
  let collect: { entry: OutlineEntry; field: "label" | "heading"; depth: number } | null = null;

  let capture: Capture | null = null;
  let headerDepth = -1;
  let skipDepth = -1;
  let quoteDepth = -1;
  /** A schedule's empowering provision: collected, then shown after the header line. */
  let empoweringDepth = -1;
  let empoweringText = "";
  let empoweringPending = false;
  let headerDone = false;
  let indent = 0;
  let inlineLabel: { text: string; parent: string; depth: number; repealed: boolean } | null = null;

  // Definitions mode only (readDefinitions): the definition paragraph being rendered, the open
  // paragraphs (outermost first; one is nested inside another only rarely), the text of each open
  // element's last <text> child (for lead-in words), and the <text> being collected.
  let definition: DefinitionCapture | null = null;
  const drafts: DefinitionDraft[] = [];
  const lastTexts: (string | null)[] = [];
  let textCollect: { depth: number; raw: string } | null = null;
  /**
   * The last definition paragraph to close, until its next sibling opens. In the XML of YA 1 of
   * the Income Tax Act 2007 (as at 2026-09-04), the lettered paragraphs of two definitions sit
   * after their <def-para>, not inside it, so <label-para> siblings are read as part of it.
   */
  let trailing: { draft: DefinitionDraft; depth: number; resumed: boolean } | null = null;
  const sink: DefinitionEntry[] = definitions ?? [];
  /** Definitions mode: the definition paragraphs of this Act now open, innermost last. */
  const openParas: { readonly depth: number; readonly id: string | null }[] = [];
  /** A `<term>` of a list of defined terms being read, in the captured element. */
  let termCollect: { depth: number; raw: string; href: string | null; into: Capture } | null =
    null;
  /** What is being rendered: a provision, or (in definitions mode) a definition paragraph. */
  const rendering = (): { readonly depth: number; readonly writer: Writer } | null =>
    capture ?? definition;

  // Mutated inside parser callbacks, so kept in an object (TypeScript cannot track closures).
  const state: {
    matches: Match[];
    /** The lists of defined terms of each match, in the same order. */
    termLists: TermLinks[];
    parseError: Error | undefined;
    stop: boolean;
    /** Schedule nesting level whose clauses are being collected, to stop at its end. */
    scheduleScope: number;
  } = { matches: [], termLists: [], parseError: undefined, stop: false, scheduleScope: -1 };

  const currentWithin = (): readonly Enclosing[] => {
    if (withinDirty) {
      withinSnapshot = [...within];
      withinDirty = false;
    }
    return withinSnapshot;
  };

  /** Whether a capture should start at this element: its ID is wanted, or its label may be. */
  const mayMatch = (entry: OutlineEntry): entry is MatchedEntry =>
    wantId === undefined
      ? hasLabelTarget && (entry.kind === "section" || entry.kind === "schedule")
      : entry.id === wantId && entry.kind !== "crosshead";

  const matches = (entry: OutlineEntry): boolean => {
    if (scoped && !isWithin(entry.within, byLabel.part, byLabel.subpart)) return false;
    if (wantSection !== undefined) {
      if (entry.kind !== "section" || normaliseLabel(entry.label) !== wantSection) return false;
      return wantSchedule === undefined
        ? entry.schedule === null
        : entry.schedule !== null && normaliseLabel(entry.schedule) === wantSchedule;
    }
    return entry.kind === "schedule" && normaliseLabel(entry.label) === wantSchedule;
  };

  const writeEmpowering = (w: Writer): void => {
    const text = empoweringText.replace(/\s+/gu, " ").trim();
    empoweringText = "";
    empoweringPending = false;
    if (text === "") return;
    w.newline(0);
    w.write(`[Empowering provision: ${text}]`);
  };
  const resetEmpowering = (): void => {
    empoweringDepth = -1;
    empoweringText = "";
    empoweringPending = false;
    headerDone = false;
  };

  /**
   * Definitions mode, when an element opens: notes where the open definition's first <text>,
   * its terms and its cross-references start, and starts a definition paragraph. A paragraph
   * nested in another gets its own writer, fed through a Tee, so it is rendered as it is
   * within the other.
   */
  const openForDefinitions = (
    name: string,
    depth: number,
    attributes: Readonly<Record<string, unknown>>,
    repealed: boolean,
  ): void => {
    if (trailing !== null && depth === trailing.depth) {
      if (name === "label-para") {
        // Rendered as it would be inside the paragraph: from the paragraph's own level.
        const { writer, leadIn } = trailing.draft;
        definition = { depth: depth - 1, writer, leadIn };
        indent = 0;
        trailing.resumed = true;
      } else {
        finishTrailing();
      }
    }
    if (name === "text" && textCollect === null) textCollect = { depth, raw: "" };
    const draft = drafts.at(-1);
    const opening = draft?.opening;
    if (draft !== undefined && opening === null && name === "text") {
      draft.opening = { depth, raw: "", terms: [], refs: [], closed: false };
    } else if (opening?.closed === false) {
      const start = opening.raw.length;
      if (name === "def-term") opening.terms.push({ start, end: -1, depth });
      if (name === "intref" || name === "extref") {
        const href = attributes["href"];
        opening.refs.push({ start, end: -1, href: typeof href === "string" ? href : null, depth });
      }
    }
    if (name !== "def-para" || notThisActDepth >= 0) return;
    const rawId = attributes["id"];
    const id = typeof rawId === "string" ? rawId : null;
    const provision =
      owners.findLast((o): o is MatchedEntry => o !== null && o.kind !== "crosshead") ?? null;
    const inRepealed = repealed || repealedFlags.includes(true);
    if (definition === null) {
      const writer = new TextWriter();
      const leadIn = lastTexts.at(-1) ?? null;
      definition = { depth, writer, leadIn };
      indent = 0;
      resetEmpowering();
      // The marker leads the paragraph's line, as it does inside its provision.
      if (repealed) writer.label("[Repealed] ");
      drafts.push({
        depth,
        id,
        repealed: inRepealed,
        provision,
        leadIn,
        writer,
        previous: null,
        opening: null,
      });
    } else if (skipDepth < 0 && headerDepth < 0) {
      const writer = new TextWriter();
      const previous = { capture: definition, writer: definition.writer };
      // The rendering rules indent this paragraph one level more than the current indent.
      definition.writer = new Tee(previous.writer, writer, indent + 1);
      const { leadIn } = definition;
      drafts.push({
        depth,
        id,
        repealed: inRepealed,
        provision,
        leadIn,
        writer,
        previous,
        opening: null,
      });
    }
  };

  /**
   * Definitions mode, when an element opens: a `<def-term>` or `<def-para>` of this Act with an
   * `id` is a place a list of defined terms can link to. The first element with an `id` keeps it.
   */
  const recordTarget = (
    targets: Map<string, TermTarget>,
    name: string,
    depth: number,
    attributes: Readonly<Record<string, unknown>>,
  ): void => {
    if (notThisActDepth >= 0 || (name !== "def-para" && name !== "def-term")) return;
    const rawId = attributes["id"];
    const id = typeof rawId === "string" ? rawId : null;
    if (name === "def-para") openParas.push({ depth, id });
    if (id === null || targets.has(id)) return;
    const provision = owners.findLast((o) => o !== null && o.kind !== "crosshead") ?? null;
    targets.set(id, {
      definitionId: openParas.at(-1)?.id ?? null,
      provisionId: provision?.id ?? null,
    });
  };

  /** A `<term>` of a list of defined terms has closed: it is kept, unless already listed. */
  const finishTerm = (term: { raw: string; href: string | null; into: Capture }): void => {
    const { into, href } = term;
    const words = asWritten(term.raw);
    const key = JSON.stringify([words, href]);
    if (words === "" || into.seen.has(key)) return;
    if (into.links.length >= MAX_TERM_LINKS) {
      into.truncated = true;
      return;
    }
    into.seen.add(key);
    into.links.push({ term: words, href });
  };

  /** Definitions mode, for each piece of text: the lead-in and opening words collected. */
  const textForDefinitions = (raw: string): void => {
    if (textCollect !== null) textCollect.raw += raw;
    const opening = drafts.at(-1)?.opening;
    if (opening?.closed === false && skipDepth < 0) opening.raw += raw;
  };

  /** Definitions mode, when an element closes: a <text> becomes its parent's last text. */
  const closeForDefinitions = (depth: number): void => {
    lastTexts.pop();
    if (openParas.at(-1)?.depth === depth) openParas.pop();
    if (textCollect !== null && depth === textCollect.depth) {
      // The lead-in is the parent's first <text> with words (an empty <text/> can follow it).
      const words = asWritten(textCollect.raw);
      if (depth > 0 && words !== "" && lastTexts[depth - 1] === null) lastTexts[depth - 1] = words;
      textCollect = null;
    }
    if (trailing !== null && depth < trailing.depth) finishTrailing();
    const opening = drafts.at(-1)?.opening;
    if (opening?.closed !== false) return;
    if (depth === opening.depth) opening.closed = true;
    for (const span of [...opening.terms, ...opening.refs]) {
      if (span.end < 0 && span.depth === depth) span.end = opening.raw.length;
    }
  };

  /** Definitions mode: a definition paragraph has closed, so its entry is complete. */
  const endDefinition = (depth: number): void => {
    if (trailing?.resumed === true && depth === trailing.depth) {
      definition = null;
      trailing.resumed = false;
      return;
    }
    const draft = drafts.at(-1);
    if (draft?.depth !== depth) return;
    drafts.pop();
    if (draft.previous === null) {
      definition = null;
      resetEmpowering();
      trailing = { draft, depth, resumed: false };
      return;
    }
    draft.previous.capture.writer = draft.previous.writer;
    finishDefinition(draft);
  };

  /** Adds the last definition paragraph to close, if it is still waiting for its siblings. */
  const finishTrailing = (): void => {
    if (trailing !== null) finishDefinition(trailing.draft);
    trailing = null;
  };

  /** Adds a definition paragraph, now that nothing more of it can follow. */
  const finishDefinition = (draft: DefinitionDraft): void => {
    const words = openingWords(draft.opening ?? { raw: "", terms: [], refs: [] });
    sink.push({
      id: draft.id,
      headwords: words.headwords,
      qualifier: words.qualifier,
      pointer: words.pointer,
      leadIn: draft.leadIn,
      text: draft.writer.finish(),
      repealed: draft.repealed,
      provision: draft.provision,
    });
  };

  parser.onerror = (error: Error) => {
    state.parseError ??= error;
  };

  parser.onopentag = (node) => {
    const name = node.name;
    const depth = names.length;
    const parentName = names.at(-1);
    const parentEntry = owners.at(-1) ?? null;
    const repealed = node.attributes["deletion-status"] === "repealed";
    // Quotation marks for inline quoted words only (whole quoted provisions in amending
    // schedules also carry quote="1" on every element), and never nested.
    const quoted = node.attributes["quote"] === "1" && INLINE_QUOTES.has(name) && quoteDepth < 0;

    if (name === "title" && parentName === "cover") titleDepth = depth;
    if (notThisActDepth < 0 && NOT_THIS_ACT.has(name)) notThisActDepth = depth;

    // Outline entries (cross-headings inside a captured provision are just rendered text).
    let entry: OutlineEntry | null = null;
    const kind = OUTLINE_ELEMENTS[name];
    if (kind !== undefined && notThisActDepth < 0 && !(kind === "crosshead" && capture !== null)) {
      const id = node.attributes["id"];
      entry = {
        kind,
        label: "",
        heading: "",
        id: typeof id === "string" ? id : null,
        repealed,
        depth: within.length,
        schedule: schedules.at(-1) ?? null,
        within: currentWithin(),
      };
      outline.push(entry);
      if (kind === "part" || kind === "subpart") {
        within.push({ kind, label: "" });
        withinDirty = true;
      }
      if (kind === "schedule") schedules.push("");
      if (kind === "crosshead") collect = { entry, field: "heading", depth };
    }

    // An outline entry's own label/heading.
    if (parentEntry !== null && collect === null && (name === "label" || name === "heading")) {
      collect = { entry: parentEntry, field: name, depth };
    }

    // By label: start a tentative capture at each section/schedule; confirmed once its label is
    // known. By ID: the element is known to be the target as soon as it opens.
    if (capture === null && !state.stop && entry !== null && mayMatch(entry)) {
      capture = {
        entry,
        depth,
        confirmed: wantId !== undefined,
        labelSeen: false,
        writer: new TextWriter(),
        repealedPending: repealed,
        links: [],
        seen: new Set(),
        truncated: false,
      };
      indent = 0;
      resetEmpowering();
    }

    if (sinks !== undefined) recordTarget(sinks.targets, name, depth, node.attributes);
    if (definitions !== undefined) openForDefinitions(name, depth, node.attributes, repealed);

    // A list of defined terms in the element being rendered (never rendered as text). Lists in a
    // quoted amendment or a note are not this provision's.
    if (
      name === "term" &&
      capture !== null &&
      notThisActDepth < 0 &&
      parentName === "term.list" &&
      names.at(-2) === "ird.aids"
    ) {
      const href = node.attributes["href"];
      termCollect = { depth, raw: "", href: typeof href === "string" ? href : null, into: capture };
    }

    let closer = "";
    const active = rendering();
    if (active !== null && depth > active.depth) {
      const w = active.writer;
      // The captured element's own label and heading form its header line.
      if (
        capture !== null &&
        depth === capture.depth + 1 &&
        (name === "label" || name === "heading")
      ) {
        headerDepth = depth;
      }
      if (skipDepth < 0 && (ALWAYS_SKIP.has(name) || (!includeHistory && HISTORY.has(name)))) {
        skipDepth = depth;
      }
      if (name === "empowering-prov" && skipDepth < 0) empoweringDepth = depth;
      if (skipDepth < 0 && headerDepth < 0) {
        if (name === "label-para" || name === "def-para") indent += 1;
        const continuesHeader = name === "heading" && HEADER_PARENTS.has(String(parentName));
        if (BLOCKS.has(name) && !continuesHeader) {
          // The first paragraph after a "(1)" label continues that line; later ones start anew.
          if (!(name === "para" && w.onlyLabel)) w.newline(indent);
        }
        if (name === "label" && parentName === "prov") w.newline(indent);
        if (name === "brk") w.newline(indent);
        // The marker stays on its figure heading's line ("Flowchart B3 ... [graphic omitted]").
        if (name === "graphic") w.mark(" [graphic omitted] ");
        // A cell separator continues the row's line, even after a list inside the previous cell.
        if (name === "entry") w.append(" | ");
        if (name === "history-note") w.write("[History] ");
        // The marker leads the element's line; its first paragraph continues on that line.
        if (repealed && !LABELLED.has(name)) w.label("[Repealed] ");
        if (quoted) {
          w.write("“");
          closer = "”";
          quoteDepth = depth;
        }

        const parentRepealed = repealedFlags.at(-1) === true;
        if (name === "label" && depth > active.depth + 1) {
          inlineLabel = { text: "", parent: String(parentName), depth, repealed: parentRepealed };
        }
        if (name === "variable" && parentName === "variable-def") {
          inlineLabel = { text: "", parent: "variable-def", depth, repealed: parentRepealed };
        }
      }
    }

    names.push(name);
    owners.push(entry);
    closers.push(closer);
    repealedFlags.push(repealed);
    if (definitions !== undefined) lastTexts.push(null);
  };

  parser.ontext = (raw: string) => {
    if (titleDepth >= 0) title += raw;
    if (collect !== null) collect.entry[collect.field] += raw;
    if (termCollect !== null) termCollect.raw += raw;
    if (definitions !== undefined) textForDefinitions(raw);
    const active = rendering();
    if (active === null || skipDepth >= 0 || headerDepth >= 0) return;
    if (empoweringDepth >= 0) {
      empoweringText += raw;
      return;
    }
    if (inlineLabel !== null) {
      inlineLabel.text += raw;
      return;
    }
    active.writer.write(raw);
  };

  parser.onclosetag = (name: string) => {
    names.pop();
    const entry = owners.pop() ?? null;
    const closer = String(closers.pop());
    repealedFlags.pop();
    const depth = names.length;
    if (definitions !== undefined) closeForDefinitions(depth);

    if (depth === titleDepth) titleDepth = -1;
    if (depth === notThisActDepth) notThisActDepth = -1;
    if (termCollect !== null && depth === termCollect.depth) {
      finishTerm(termCollect);
      termCollect = null;
    }
    if (collect !== null && depth === collect.depth) {
      const { entry: owner, field } = collect;
      owner[field] = owner[field].replace(/\s+/gu, " ").trim();
      collect = null;
      if (field === "label" && (owner.kind === "part" || owner.kind === "subpart")) {
        // A schedule's head1 is mapped to "part", but some are labelled "Subpart ...".
        const kind =
          owner.kind === "part" && /^subpart\b/iu.test(owner.label) ? "subpart" : owner.kind;
        within[within.length - 1] = { kind, label: owner.label };
        withinDirty = true;
      }
      if (field === "label" && owner.kind === "schedule") {
        schedules[schedules.length - 1] = owner.label;
      }
    }

    const active = rendering();
    if (active !== null) {
      const w = active.writer;
      if (capture !== null && depth === headerDepth) {
        headerDepth = -1;
        if (name === "label" && !capture.labelSeen) {
          capture.labelSeen = true;
          if (capture.confirmed || matches(capture.entry)) {
            capture.confirmed = true;
            w.newline(0);
            // A part or subpart (only ever captured by ID) is headed "Part 2", as it is in a
            // schedule's text.
            const { kind, label } = capture.entry;
            const word = kind === "part" || kind === "subpart" ? partWord(kind, label) : "";
            if (label !== "") w.write(`${word}${label} `);
          } else {
            capture = null;
          }
        } else if (name === "heading" && capture.confirmed) {
          w.write(capture.entry.heading);
          if (capture.repealedPending) {
            w.write(" [Repealed]");
            capture.repealedPending = false;
          }
          headerDone = true;
          if (empoweringPending) writeEmpowering(w);
        }
      } else if (inlineLabel !== null && depth === inlineLabel.depth) {
        const label = inlineLabel.text.replace(/\s+/gu, " ").trim();
        const suffix = inlineLabel.repealed ? "[Repealed] " : "";
        if (BRACKET_LABEL_PARENTS.has(inlineLabel.parent)) {
          w.label(`${label === "" ? "" : `(${label}) `}${suffix}`);
        } else if (PLAIN_LABEL_PARENTS.has(inlineLabel.parent)) {
          w.label(`${label === "" ? "" : `${label} `}${suffix}`);
        } else {
          const { parent } = inlineLabel;
          const word = parent === "part" || parent === "subpart" ? partWord(parent, label) : "";
          w.write(`${label === "" ? "" : `${word}${label} `}${suffix}`);
        }
        inlineLabel = null;
      }
      if (rendering() !== null && depth === empoweringDepth) {
        empoweringDepth = -1;
        if (headerDone) writeEmpowering(w);
        else empoweringPending = true;
      }
      if (rendering() !== null && depth === skipDepth) skipDepth = -1;
      else if (rendering() !== null && skipDepth < 0 && headerDepth < 0) {
        if (name === "row") w.append(" |");
        if (name === "table") w.newline(indent);
        if (closer !== "") w.append(closer);
        // Words after a block (closing words such as "shall be deemed ..." after a list of
        // paragraphs, text after a list item or signature line) belong to the enclosing element:
        // they start a new line at its indent instead of running on. Blocks that follow already
        // start their own line, so only loose words are affected.
        if (name === "label-para" || name === "def-para") indent -= 1;
        if (BLOCKS.has(name)) w.breakBeforeText(indent);
        if (depth === quoteDepth) quoteDepth = -1;
      }
      if (capture !== null && depth === capture.depth) {
        // By label, only an element whose label was checked can match (an element with no <label>
        // never confirms, so it can never be returned for an arbitrary target). By ID, the
        // element was confirmed when it opened.
        if (capture.confirmed) {
          if (capture.repealedPending) {
            w.newline(0);
            w.write("[Repealed]");
          }
          state.matches.push({ entry: capture.entry, text: capture.writer.finish() });
          state.termLists.push({ links: capture.links, truncated: capture.truncated });
          // Clauses can repeat across parts of one schedule: read to the end of that schedule.
          // Not when chosen by ID: one element has it, so there is nothing more to look for.
          if (
            wantId === undefined &&
            capture.entry.kind === "section" &&
            capture.entry.schedule !== null
          ) {
            state.scheduleScope = schedules.length;
          }
        }
        capture = null;
        resetEmpowering();
      }
      if (definitions !== undefined) endDefinition(depth);
    }

    if (entry !== null) {
      if (entry.kind === "part" || entry.kind === "subpart") {
        within.pop();
        withinDirty = true;
      }
      if (entry.kind === "schedule") {
        if (schedules.length === state.scheduleScope) state.scheduleScope = -1;
        schedules.pop();
      }
    }
    // By label: stop once a live match is found (and any schedule being scanned for duplicate
    // clause numbers has ended), or enough matches are collected. By ID: stop at the match.
    const live = state.matches.some((m) => !m.entry.repealed);
    const wholeSchedule = wantSection === undefined;
    const done =
      wantId === undefined
        ? live && state.scheduleScope < 0 && !wholeSchedule
        : state.matches.length > 0;
    if (state.matches.length >= MAX_MATCHES || done) state.stop = true;
  };

  for await (const chunk of chunks) {
    parser.write(chunk);
    if (state.parseError !== undefined) break;
    if (state.stop && options.fullOutline !== true) break;
  }
  // A definition that was the last thing read before the XML stopped being readable.
  finishTrailing();
  const stoppedEarly = state.stop && options.fullOutline !== true;
  if (state.parseError === undefined && !stoppedEarly) parser.close();
  if (
    state.parseError !== undefined &&
    state.matches.length === 0 &&
    (definitions === undefined || definitions.length === 0)
  ) {
    throw xmlErrors.unreadable();
  }

  const live = state.matches.findIndex((m) => !m.entry.repealed);
  const chosen = live < 0 ? 0 : live;
  const preferred = state.matches[chosen];
  return {
    title: title.replace(/\s+/gu, " ").trim(),
    outline,
    matches: state.matches,
    found: preferred?.entry ?? null,
    text: preferred?.text ?? null,
    terms: state.termLists[chosen] ?? NO_TERMS,
    incomplete: state.parseError !== undefined,
  };
}
