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
import { normaliseTerm } from "../text/definitions.js";
import { readDefinitions, type DefinitionEntry, type MatchedEntry } from "../text/document.js";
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
  /** Each definition, with its headwords in matching form. */
  readonly entries: readonly {
    readonly definition: DefinitionEntry;
    readonly keys: readonly string[];
  }[];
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

/** The text cache key of a version's definitions (rendered provisions start with a version_id). */
const indexKey = (versionId: string): string => JSON.stringify(["definitions", versionId]);

/** An index of what one read of the XML found. */
function indexOf(title: string, definitions: readonly DefinitionEntry[]): DefinitionIndex {
  const entries = definitions.map((d) => ({ definition: d, keys: d.headwords.map(normaliseTerm) }));
  // Text, headwords, qualifier and pointer words, plus a little per entry.
  const weight = definitions.reduce(
    (sum, d) =>
      sum +
      d.text.length +
      d.headwords.join("").length +
      (d.qualifier?.length ?? 0) +
      (d.pointer?.words.length ?? 0) +
      256,
    title.length,
  );
  return { title, entries, weight };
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
  if (existing !== undefined && !(refresh && existing.started < tracker.started)) return existing;

  const key = indexKey(versionId);
  const controller = new AbortController();
  const run = async (): Promise<Built> => {
    try {
      const doc = await readDefinitions(deps.xml(versionId, controller.signal));
      const index = indexOf(doc.title, doc.definitions);
      if (!doc.incomplete) {
        const { textMs } = deps.cacheLifetimes ?? cacheLifetimes();
        deps.textCache?.set(key, index, textMs);
      } else if (refresh) {
        deps.textCache?.delete(key);
      }
      return { index, incomplete: doc.incomplete, fetchedAt: deps.now(), mark: nextMark() };
    } catch (error) {
      if (refresh && error instanceof ApiError && error.kind === "not_found") {
        deps.textCache?.delete(key);
      }
      throw error;
    }
  };
  const shared: SharedBuild = {
    promise: run().finally(() => {
      if (perSource.get(versionId) === shared) perSource.delete(versionId);
    }),
    started: nextMark(),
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

/** Length of the beginning two strings share. */
function sharedPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  return i;
}

/**
 * Headwords that share the longest beginning with the term (at least MIN_SHARED_PREFIX
 * characters), in alphabetical order. They are suggestions, not matches.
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
    .sort()
    .slice(0, MAX_SUGGESTIONS);
}

const TargetSchema = z.object({
  text: z.string().describe("The linked words, as written, e.g. section CE 7."),
  provision_id: z
    .string()
    .nullable()
    .describe("The ID the XML links them to (null if it gives none in the DLM or LMS format)."),
});

const MatchSchema = z.object({
  headwords: z
    .array(z.string())
    .describe(
      "The paragraph's headwords as printed: usually one; more where the paragraph defines several terms joined by and, or or a comma.",
    ),
  definition_id: z
    .string()
    .nullable()
    .describe("The definition paragraph's own DLM or LMS ID (null if it has none)."),
  repealed: z
    .boolean()
    .describe("True if the definition, or the provision part it sits in, is marked repealed."),
  provision: z
    .object({
      label: z.string(),
      heading: z.string(),
      description: z
        .string()
        .describe('The provision in words, e.g. "section YA 1" or "clause 2 of schedule 1".'),
      provision_id: z.string().nullable(),
      provision_permalink: z
        .string()
        .nullable()
        .describe("Dated link to the provision in exactly this version (cite this)."),
    })
    .nullable()
    .describe(
      "The provision the definition is in. Pass its provision_id to get_provision_text to read it whole.",
    ),
  lead_in: z
    .string()
    .nullable()
    .describe(
      'The words that lead in to the definitions, as written, e.g. "In this Act, unless the context requires otherwise,—" or "In this subpart,—".',
    ),
  qualifier: z
    .string()
    .nullable()
    .describe(
      'Words between the headword and "means" (or a similar word), as written, e.g. "in subpart EE" or "for a person". Null if there are none.',
    ),
  pointer: z
    .object({
      words: z.string().describe('The words from "is defined in" (or similar) on, as written.'),
      targets: z.array(TargetSchema),
    })
    .nullable()
    .describe(
      'Set when the definition points elsewhere ("is defined in", "has the meaning given in", "has the same meaning as") instead of defining the term itself. The pointer is not followed.',
    ),
  text: z.string().describe("The whole definition paragraph, rendered as in get_provision_text."),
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
      "Only when nothing matches: headwords that begin the same way. Suggestions, not matches.",
    ),
  notes: z.array(z.string()),
});

/** The notes on every result: what the tool cannot see, and that it does not choose. */
const LIMITS_NOTE =
  "Only definition paragraphs whose headword is this term are listed, so the list may be incomplete: local overrides (a provision that applies a definition with changes, or as if part of it were omitted), definitions inside operative provisions, and definitions in other Acts are not detected.";
const CONTEXT_NOTE =
  "Which definition applies depends on context: check each match's lead_in and qualifier against the provision being applied. This tool does not choose between them.";
const POINTER_NOTE =
  "A pointer (is defined in, has the meaning given in) is given as written and is not followed. To read the target, pass its provision_id to get_provision_text.";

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
            targets: d.pointer.targets.map((t) => ({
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
    'A definition that points elsewhere ("is defined in", "has the meaning given in") is returned as written, with the target\'s ID where the XML links it, and is not followed.',
    "Not detected: local overrides, definitions inside operative provisions, and definitions in other Acts.",
    "If nothing matches, it says so and suggests headwords that begin the same way.",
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
    const suggestions = found.length === 0 ? suggestionsFor(index, wanted) : [];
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
              `No definition paragraph in ${versionId} has the headword "${term}".${suggestions.length === 0 ? "" : ` Headwords that begin the same way (suggestions, not matches): ${suggestions.join("; ")}.`}`,
            ]
          : []),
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
