/**
 * get_definition: every definition of a term in one version, from the official XML (issue #181).
 *
 * The version's definition paragraphs are read once into an index, kept in the text cache for
 * the text lifetime. Concurrent calls for the same version share one build. A build stops only
 * when every call waiting on it has been cancelled, so one caller's cancellation never fails the
 * others.
 */
import { z } from "zod";
import { cacheLifetimes, FetchTracker, nextMark } from "../api/cache.js";
import { ApiError, apiErrors } from "../api/errors.js";
import { DefinedTermSchema } from "../domain/schemas.js";
import { normaliseTerm, outsideParentheses } from "../text/definitions.js";
import {
  readDefinitions,
  type DefinitionEntry,
  type MatchedEntry,
  type TermTarget,
} from "../text/document.js";
import { safeCut } from "../text/slice.js";
import {
  cacheNotes,
  cleanText,
  defineTool,
  permalink,
  PermalinkSchema,
  provisionIdOf,
  provisionLinks,
  READ_ONLY_API_TOOL,
  type ToolDeps,
} from "./shared.js";
import { describeEntry, TEXT_SOURCE_NOTE, versionInfo, VersionInfoShape } from "./text-common.js";
import { refineSelector, selectVersion, VersionSelectorShape } from "./versions.js";

/** Most matches returned in one result. */
const MAX_MATCHES = 10;
/**
 * Most characters of definition text returned in one result. The longest definition paragraphs
 * checked rendered to 6,323 characters ("core acquisition price", Income Tax Act 2007 as at
 * 2026-09-04) and 5,474 ("tax", Tax Administration Act 1994 as at 2026-10-01).
 *
 * @internal Exported for tests.
 */
export const MAX_TEXT_CHARS = 30_000;
/** Most suggestions offered when nothing matches. */
const MAX_SUGGESTIONS = 20;
/** Shortest shared beginning for a headword to be offered as a suggestion. */
const MIN_SHARED_PREFIX = 3;

/** A version's definitions, as kept in the text cache. */
interface DefinitionIndex {
  readonly title: string;
  /**
   * Each definition, with its headwords in matching form, and the items of any list in its
   * opening words (a headword or qualifier such as "estate in relation to land, interest in land,
   * and similar terms"), which may define further terms with the headword.
   */
  readonly entries: readonly {
    readonly definition: DefinitionEntry;
    readonly keys: readonly string[];
    readonly listed: readonly string[];
  }[];
  /** Where each defined term and definition paragraph sits, by `id` (for get_provision_text). */
  readonly targets: ReadonlyMap<string, TermTarget>;
  /** Approximate size in characters, for the text cache's budget. */
  readonly weight: number;
}

/** What one build gives every call waiting on it. */
interface Built {
  readonly index: DefinitionIndex;
  readonly incomplete: boolean;
  readonly fetchedAt: number;
  readonly mark: number;
}

/** One build in progress, shared by the calls waiting on it. */
interface SharedBuild {
  readonly promise: Promise<Built>;
  /** When the build started, in the order of events: a refresh never joins an older build. */
  readonly started: number;
  readonly controller: AbortController;
  waiting: number;
}

/**
 * Builds in progress, per XML source (one per server, so tests with their own sources never
 * share a build), then per version.
 */
const builds = new WeakMap<ToolDeps["xml"], Map<string, SharedBuild>>();

/**
 * When each kept copy was last dropped by a refresh, per text cache, in the order of events. A
 * build that started before the drop does not store its older read afterwards. An entry is
 * removed once a newer read is stored, so there is at most one per version dropped and not yet
 * stored again.
 */
const drops = new WeakMap<object, Map<string, number>>();

/** Drops the kept copy, and records when. */
function dropKept(cache: ToolDeps["textCache"], key: string): void {
  if (cache === undefined) return;
  cache.delete(key);
  const marks = drops.get(cache) ?? new Map<string, number>();
  drops.set(cache, marks);
  marks.set(key, nextMark());
}

/**
 * Stores a build's read unless a copy was stored, or dropped, after the build started: either is
 * newer than this read.
 */
function keep(deps: ToolDeps, key: string, started: number, index: DefinitionIndex): void {
  const cache = deps.textCache;
  if (cache === undefined || cache.read(key, started) !== undefined) return;
  const marks = drops.get(cache);
  if ((marks?.get(key) ?? 0) > started) return;
  marks?.delete(key);
  const { textMs } = deps.cacheLifetimes ?? cacheLifetimes();
  cache.set(key, index, textMs);
}

/** The text cache key of a version's definitions (rendered provisions start with a version_id). */
const indexKey = (versionId: string): string => JSON.stringify(["definitions", versionId]);

/** The items of a list ("a, b, and c"), in matching form; none if there is only one. */
function listItems(items: readonly string[]): string[] {
  const keys = items.map((item) => normaliseTerm(item.replace(/^\s*(?:and|or)\s+/u, "")));
  return keys.length > 1 ? keys.filter((key) => key !== "") : [];
}

/** The items of a headword that is a list ("associated, associated person, person associated"). */
const headwordItems = (headword: string): string[] => listItems(headword.split(","));

/**
 * The items of a qualifier that is a list ("in relation to land, interest in land, and similar
 * terms"): split at commas outside parentheses, and only up to "the definition(s) of", after
 * which the terms are references, not further terms defined here.
 */
function qualifierItems(qualifier: string): string[] {
  const blanked = outsideParentheses(qualifier);
  const items: string[] = [];
  let start = 0;
  for (const comma of blanked.matchAll(/,/gu)) {
    items.push(qualifier.slice(start, comma.index));
    start = comma.index + 1;
  }
  items.push(qualifier.slice(start));
  const reference = items.findIndex((item) => /\bdefinitions? of\b/u.test(item));
  return listItems(reference === -1 ? items : items.slice(0, reference));
}

/** Approximate size of one target in the index: its key and two IDs, plus a little. */
const TARGET_WEIGHT = 64;

/** An index of what one read of the XML found. */
function indexOf(
  title: string,
  definitions: readonly DefinitionEntry[],
  targets: ReadonlyMap<string, TermTarget>,
): DefinitionIndex {
  const entries = definitions.map((d) => ({
    definition: d,
    keys: d.headwords.map(normaliseTerm),
    listed: [...d.headwords.flatMap(headwordItems), ...qualifierItems(d.qualifier ?? "")],
  }));
  // Text, headwords, qualifier and pointer words, listed items, plus a little per entry.
  const weight = entries.reduce(
    (sum, { definition: d, listed }) =>
      sum +
      d.text.length +
      d.headwords.join("").length +
      (d.qualifier?.length ?? 0) +
      (d.pointer?.words.length ?? 0) +
      listed.join("").length +
      256,
    title.length + targets.size * TARGET_WEIGHT,
  );
  return { title, entries, targets, weight };
}

/**
 * Reads the version's definitions, or joins a read already in progress. The read is stored in
 * the text cache (unless it stopped part-way). A refresh never joins a read that started before
 * its call. As for a rendered provision, a refresh whose XML is answered with 404, or whose read
 * cannot be kept, drops the kept copy.
 */
function build(
  deps: ToolDeps,
  versionId: string,
  refresh: boolean,
  tracker: FetchTracker,
): SharedBuild {
  const perSource = builds.get(deps.xml) ?? new Map<string, SharedBuild>();
  builds.set(deps.xml, perSource);
  const existing = perSource.get(versionId);
  // A build that every caller has left is stopping, so it is never joined. A refresh never joins a
  // build that started before its call.
  if (
    existing !== undefined &&
    !existing.controller.signal.aborted &&
    !(refresh && existing.started < tracker.started)
  ) {
    return existing;
  }

  const key = indexKey(versionId);
  const controller = new AbortController();
  const started = nextMark();
  const run = async (): Promise<Built> => {
    try {
      const doc = await readDefinitions(deps.xml(versionId, controller.signal));
      const index = indexOf(doc.title, doc.definitions, doc.targets);
      if (!doc.incomplete) {
        keep(deps, key, started, index);
      } else if (refresh) {
        dropKept(deps.textCache, key);
      }
      return { index, incomplete: doc.incomplete, fetchedAt: deps.now(), mark: nextMark() };
    } catch (error) {
      if (refresh && error instanceof ApiError && error.kind === "not_found") {
        dropKept(deps.textCache, key);
      }
      throw error;
    }
  };
  const shared: SharedBuild = {
    promise: run().finally(() => {
      if (perSource.get(versionId) === shared) perSource.delete(versionId);
    }),
    started,
    controller,
    waiting: 0,
  };
  perSource.set(versionId, shared);
  return shared;
}

/**
 * Waits for a shared build. If this caller is cancelled first, it stops waiting at once; the
 * build itself stops only when no call is left waiting on it.
 */
async function waitFor(shared: SharedBuild, signal: AbortSignal): Promise<Built> {
  shared.waiting += 1;
  const { promise: cancelled, reject } = Promise.withResolvers<never>();
  // Set by the abort listener (kept in an object: TypeScript cannot track closures).
  const caller = { left: false };
  const onAbort = (): void => {
    caller.left = true;
    shared.waiting -= 1;
    if (shared.waiting === 0) shared.controller.abort();
    reject(apiErrors.cancelled());
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([shared.promise, cancelled]);
  } finally {
    if (!caller.left) shared.waiting -= 1;
    signal.removeEventListener("abort", onAbort);
  }
}

/** The version's definitions: from the text cache, or from the XML. */
async function definitionsOf(
  deps: ToolDeps,
  versionId: string,
  refresh: boolean,
  signal: AbortSignal,
  tracker: FetchTracker,
): Promise<{ readonly index: DefinitionIndex; readonly incomplete: boolean }> {
  const cached = deps.textCache?.read(indexKey(versionId), refresh ? tracker.started : undefined);
  if (cached !== undefined) {
    tracker.record(cached.storedAt, cached.mark);
    return { index: cached.value as DefinitionIndex, incomplete: false };
  }
  // A call cancelled already neither starts a read nor joins one (a read it started would have
  // no caller waiting to stop it).
  if (signal.aborted) throw apiErrors.cancelled();
  const built = await waitFor(build(deps, versionId, refresh, tracker), signal);
  tracker.record(built.fetchedAt, built.mark);
  return built;
}

/**
 * Where the definitions of a version's defined terms are (issue #182), from the same kept index
 * and the same shared read as get_definition. `incomplete` is true if the XML stopped being
 * readable part-way, so a target not found may just not have been reached.
 */
export async function definitionTargets(
  deps: ToolDeps,
  versionId: string,
  refresh: boolean,
  signal: AbortSignal,
  tracker: FetchTracker,
): Promise<{ readonly targets: ReadonlyMap<string, TermTarget>; readonly incomplete: boolean }> {
  const { index, incomplete } = await definitionsOf(deps, versionId, refresh, signal, tracker);
  return { targets: index.targets, incomplete };
}

/** Length of the beginning two strings share. */
function sharedPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
}

/**
 * Headwords that share the longest beginning with the term (at least MIN_SHARED_PREFIX
 * characters), in alphabetical order. They are suggestions, not matches; the caller keeps at most
 * MAX_SUGGESTIONS.
 */
function suggestionsFor(index: DefinitionIndex, wanted: string): string[] {
  const byKey = new Map<string, string>();
  for (const { definition, keys } of index.entries) {
    keys.forEach((key, i) => {
      if (!byKey.has(key)) byKey.set(key, String(definition.headwords[i]));
    });
  }
  const scored = [...byKey].map(([key, headword]) => ({
    headword,
    score: sharedPrefix(key, wanted),
  }));
  const best = Math.max(0, ...scored.map((s) => s.score));
  if (best < MIN_SHARED_PREFIX) return [];
  return scored
    .filter((s) => s.score === best)
    .map((s) => cleanText(s.headword))
    .sort();
}

const ReferenceSchema = z.object({
  text: z.string().describe("The linked words, e.g. section CE 7."),
  provision_id: z.string().nullable().describe("Null if the XML gives no DLM or LMS ID."),
});

const MatchSchema = z.object({
  headwords: z
    .array(z.string())
    .describe("The terms the paragraph defines, as printed: usually one."),
  definition_id: z.string().nullable().describe("The paragraph's own ID (null if none)."),
  repealed: z.boolean().describe("True if it, or the part it sits in, is marked repealed."),
  provision: z
    .object({
      label: z.string(),
      heading: z.string(),
      description: z.string().describe('e.g. "section YA 1".'),
      provision_id: z.string().nullable(),
      provision_permalink: z.string().nullable().describe("Dated link to cite."),
    })
    .nullable()
    .describe("The provision it is in."),
  lead_in: z
    .string()
    .nullable()
    .describe('The words leading in to the definitions, e.g. "In this subpart,—".'),
  qualifier: z
    .string()
    .nullable()
    .describe('Words between the headword and "means" (or similar), e.g. "in subpart EE".'),
  pointer: z
    .object({
      words: z.string().describe('The words from "is defined in" (or similar) on.'),
      references: z
        .array(ReferenceSchema)
        .describe(
          "Every cross-reference in these words, in order, with the ID the XML links it to. The first is usually where the term is defined; later ones may give the scope ('for the purposes of …').",
        ),
    })
    .nullable()
    .describe('Set when the definition points elsewhere ("is defined in"). Not followed.'),
  text: z.string().describe("The whole paragraph, rendered as in get_provision_text."),
});

const InputSchema = z
  .strictObject({ ...VersionSelectorShape, term: DefinedTermSchema })
  .superRefine((args, ctx) => {
    refineSelector(args, ctx);
  });

const OutputSchema = z.object({
  ...VersionInfoShape,
  title: z.string(),
  permalink: PermalinkSchema,
  term: z.string().describe("The term as given."),
  total_matches: z
    .number()
    .int()
    .describe("How many definition paragraphs in this version have this headword."),
  matches: z
    .array(MatchSchema)
    .describe(
      `Every match, in document order, up to ${String(MAX_MATCHES)} matches and ${MAX_TEXT_CHARS.toLocaleString("en-NZ")} characters of text. The tool never picks one.`,
    ),
  truncated: z.boolean().describe("True if a limit was reached: the notes say what was left out."),
  suggestions: z
    .array(z.string())
    .describe(
      "Not matches: headwords of paragraphs whose opening words list this term with others, and, when nothing matches, headwords that begin the same way.",
    ),
  notes: z.array(z.string()),
});

/** The notes on every result: what the tool cannot see, and that it does not choose. */
const LIMITS_NOTE =
  "Only definition paragraphs whose headword is this term are listed, so the list may be incomplete: local overrides (a provision that applies a definition with changes, or as if part of it were omitted), definitions inside operative provisions, and definitions in other Acts are not detected.";
const CONTEXT_NOTE =
  "Which definition applies depends on context: check each match's lead_in and qualifier against the provision being applied. This tool does not choose between them.";
const POINTER_NOTE =
  "A pointer (is defined in, has the meaning given in) is given as written, with the IDs of the provisions these words link to, and is not followed. To read one, pass its provision_id to get_provision_text.";

/** Describes a match, with links into the version it was read from. */
function matchOf(
  d: DefinitionEntry,
  versionId: string,
  text: string,
): z.output<typeof MatchSchema> {
  return {
    headwords: d.headwords.map(cleanText),
    definition_id: provisionIdOf(d.id),
    repealed: d.repealed,
    provision: d.provision === null ? null : provisionOf(d.provision, versionId),
    lead_in: d.leadIn === null ? null : cleanText(d.leadIn),
    qualifier: d.qualifier === null ? null : cleanText(d.qualifier),
    pointer:
      d.pointer === null
        ? null
        : {
            words: cleanText(d.pointer.words),
            references: d.pointer.references.map((t) => ({
              text: cleanText(t.text),
              provision_id: t.href === null ? null : provisionIdOf(t.href),
            })),
          },
    text,
  };
}

/** The provision a definition is in, with its ID and dated link. */
function provisionOf(
  entry: MatchedEntry,
  versionId: string,
): NonNullable<z.output<typeof MatchSchema>["provision"]> {
  const { provision_id, provision_permalink } = provisionLinks(versionId, entry.id);
  return {
    label: cleanText(entry.label),
    heading: cleanText(entry.heading),
    description: describeEntry(entry),
    provision_id,
    provision_permalink,
  };
}

/** Where a match that was left out is, for the note: "section YA 1 (DLM1520898)". */
function placeOf(d: DefinitionEntry): string {
  const where = d.provision === null ? "outside any provision" : describeEntry(d.provision);
  const id = provisionIdOf(d.id);
  return id === null ? where : `${where} (definition_id ${id})`;
}

export const getDefinition = defineTool({
  name: "get_definition",
  title: "Definitions of a term",
  description: [
    "Get every definition of a term in one version, from the official XML, without reading a whole definitions section.",
    "Choose the version with work_id (+ as_at, default today in New Zealand) or version_id.",
    "It matches the headwords of definition paragraphs exactly, ignoring case and spacing only (no fuzzy matching), and returns every match: it never picks one, because which definition applies depends on context.",
    "Each match gives the provision it is in (label, heading, provision_id and a dated provision_permalink to cite), the lead-in words (e.g. In this Act, unless the context requires otherwise), any qualifier after the headword (e.g. in subpart EE), whether it is repealed, and its text.",
    'A definition that points elsewhere ("is defined in", "has the meaning given in") is returned as written, with the IDs of the provisions these words link to, and is not followed.',
    "Not detected: local overrides, definitions inside operative provisions, and definitions in other Acts.",
    "If nothing matches, it says so and suggests headwords that begin the same way. It also names paragraphs whose opening words list the term with others.",
  ].join(" "),
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
  annotations: READ_ONLY_API_TOOL,
  async run(args, deps, signal) {
    const tracker = new FetchTracker();
    const selected = await selectVersion(args, deps, signal, tracker);
    const { record } = selected;
    const versionId = record.version_id;
    const { index, incomplete } = await definitionsOf(
      deps,
      versionId,
      args.refresh === true,
      signal,
      tracker,
    );
    const wanted = normaliseTerm(args.term);
    const found = index.entries.filter((e) => e.keys.includes(wanted)).map((e) => e.definition);

    // Matches in document order, within both limits. The first is always returned, cut to the
    // character limit if it alone is longer.
    const matches: z.output<typeof MatchSchema>[] = [];
    let chars = 0;
    let cut = false;
    for (const d of found) {
      if (matches.length === MAX_MATCHES) break;
      if (matches.length > 0 && chars + d.text.length > MAX_TEXT_CHARS) break;
      let text = d.text;
      if (text.length > MAX_TEXT_CHARS) {
        text = `${text.slice(0, safeCut(text, MAX_TEXT_CHARS))}\n[Text cut at ${MAX_TEXT_CHARS.toLocaleString("en-NZ")} characters: read the whole provision with get_provision_text and its provision_id.]`;
        cut = true;
      }
      chars += text.length;
      matches.push(matchOf(d, versionId, text));
    }
    const left = found.slice(matches.length);
    // Paragraphs that list the term in their opening words, without it as a headword.
    const listedIn = index.entries
      .filter((e) => !e.keys.includes(wanted) && e.listed.includes(wanted))
      .map((e) => e.definition);
    const prefixed = (found.length === 0 ? suggestionsFor(index, wanted) : []).slice(
      0,
      MAX_SUGGESTIONS,
    );
    const suggestions = [
      ...new Set([...listedIn.flatMap((d) => d.headwords.map(cleanText)), ...prefixed]),
    ].slice(0, MAX_SUGGESTIONS);
    const term = cleanText(args.term);

    return {
      ...versionInfo(record),
      title: cleanText(index.title === "" ? record.title : index.title),
      permalink: permalink(versionId),
      term,
      total_matches: found.length,
      matches,
      truncated: left.length > 0 || cut,
      suggestions,
      notes: [
        TEXT_SOURCE_NOTE,
        ...selected.notes,
        ...(found.length === 0
          ? [
              `No definition paragraph in ${versionId} has the headword "${term}". A term defined in another term's paragraph, after that paragraph's headword, may not be detected.${prefixed.length === 0 ? "" : ` Headwords that begin the same way (suggestions, not matches): ${prefixed.join("; ")}.`}`,
            ]
          : []),
        ...(listedIn.length === 0
          ? []
          : [
              `"${term}" is listed with other terms in the opening words of: ${listedIn
                .slice(0, 10)
                .map((d) => `${d.headwords.map(cleanText).join(", ")} (${placeOf(d)})`)
                .join(
                  "; ",
                )}${listedIn.length > 10 ? "; and more" : ""}. Such a paragraph may define it too: read it to check.`,
            ]),
        ...(left.length === 0
          ? []
          : [
              `Showing ${String(matches.length)} of ${String(found.length)} matches: the limit of ${String(MAX_MATCHES)} matches or ${MAX_TEXT_CHARS.toLocaleString("en-NZ")} characters was reached. Not shown: ${left.slice(0, 25).map(placeOf).join("; ")}${left.length > 25 ? "; and more" : ""}. Read them with get_provision_text and the provision's provision_id.`,
            ]),
        ...(cut ? ["The text of the first match was cut at the character limit."] : []),
        LIMITS_NOTE,
        CONTEXT_NOTE,
        ...(matches.some((m) => m.pointer !== null) ? [POINTER_NOTE] : []),
        ...(incomplete
          ? [
              "The official XML of this version could not be read to the end, so definitions after that point are missing. Try again, or check the version on legislation.govt.nz.",
            ]
          : []),
        ...cacheNotes(tracker, deps.now()),
      ],
    };
  },
});
