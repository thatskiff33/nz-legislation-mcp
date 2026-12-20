/**
 * get_provision_text: the text of one section, schedule clause or schedule, chosen by label, or
 * of one section, clause, schedule, part or subpart chosen by its DLM or LMS ID.
 */
import { z } from "zod";
import { cacheLifetimes, FetchTracker, MemoryCache, nextMark } from "../api/cache.js";
import { ApiError } from "../api/errors.js";
import {
  MAX_TERM_LINKS,
  readLegislation,
  type ReadResult,
  type TermLinks,
} from "../text/document.js";
import { pageBounds } from "../text/slice.js";
import { definitionTargets } from "./get-definition.js";
import {
  cacheNotes,
  cleanText,
  defineTool,
  permalink,
  PermalinkSchema,
  provisionIdOf,
  READ_ONLY_API_TOOL,
  ToolInputError,
  type ToolDeps,
} from "./shared.js";
import {
  describeScope,
  describeTarget,
  scopeHint,
  duplicatesNote,
  idNotFound,
  provisionInfo,
  ProvisionInfoSchema,
  ProvisionShape,
  refineProvision,
  selectorOf,
  suggestLabels,
  type Selector,
  TEXT_SOURCE_NOTE,
  versionInfo,
  VersionInfoShape,
} from "./text-common.js";
import { refineSelector, selectVersion, VersionSelectorShape } from "./versions.js";

const DEFAULT_MAX_CHARS = 15_000;
/** Most rendered provisions kept by the text cache. */
const TEXT_CACHE_MAX_ENTRIES = 50;
/**
 * Total size budget for the text cache, in UTF-16 code units (about 2 bytes each, so
 * at most about 64 MB of text, less for plain ASCII). One rendered document can be up to
 * 2,000,000 characters.
 *
 * @internal Exported for tests.
 */
export const TEXT_CACHE_MAX_CHARS = 32_000_000;

/**
 * Approximate size of a cached rendering: its text and title, plus a little per match and per
 * listed defined term. A version's definitions (get_definition) carry their own `weight`.
 */
function renderedWeight(value: unknown): number {
  const { weight } = value as { readonly weight?: unknown };
  if (typeof weight === "number") return weight;
  const rendered = value as Rendered;
  // A value stored from elsewhere (a test) may have no terms.
  const { terms } = value as { readonly terms?: TermLinks };
  const links = (terms?.links ?? []).reduce((sum, link) => sum + link.term.length + 32, 0);
  // Only renderings with text are cached; String() keeps this branch-free for a null.
  return (
    String(rendered.text).length + rendered.title.length + rendered.matches.length * 256 + links
  );
}

/** The rendered-text cache, bounded by entry count and by total size. */
export function createTextCache(now: () => number = Date.now): MemoryCache {
  return new MemoryCache(TEXT_CACHE_MAX_ENTRIES, now, {
    maxWeight: TEXT_CACHE_MAX_CHARS,
    weigh: renderedWeight,
  });
}

interface Rendered {
  readonly title: string;
  readonly matches: ReadResult["matches"];
  readonly found: ReadResult["found"];
  readonly text: ReadResult["text"];
  /** Collected with every rendering, so the cache key does not depend on include_defined_terms. */
  readonly terms: ReadResult["terms"];
  readonly outline: ReadResult["outline"];
  readonly incomplete: ReadResult["incomplete"];
}

/**
 * Reads (or, unless the cache is off, reuses) the rendered provision, so paging
 * through a long provision does not download the whole document again for every page.
 * With `args.refresh` a rendering cached before this tool call started is not used, and the
 * new one replaces it. The tracker records when the rendering used was made: now, or when the
 * cached one was stored.
 */
async function readCached(
  deps: ToolDeps,
  versionId: string,
  selector: Selector,
  args: { include_history?: boolean | undefined; refresh?: boolean | undefined },
  signal: AbortSignal,
  tracker: FetchTracker,
): Promise<Rendered> {
  // The key is the version and the whole target (labels, or the one ID), so a rendering chosen
  // by ID and one chosen by label are kept apart, and neither can be served for the other.
  const key = JSON.stringify([versionId, selector.target, args.include_history === true]);
  const refresh = args.refresh === true;
  const cached = deps.textCache?.read(key, refresh ? tracker.started : undefined);
  if (cached !== undefined) {
    tracker.record(cached.storedAt, cached.mark);
    return cached.value as Rendered;
  }
  let doc: ReadResult;
  try {
    doc = await readLegislation(deps.xml(versionId, signal), {
      target: selector.target,
      includeHistory: args.include_history === true,
    });
  } catch (error) {
    // A refresh that the website answers with 404 (this version's text no longer exists)
    // ends the rendering it was asked to replace. An ordinary read does not delete: it had
    // no kept rendering when it started, and one stored since then is another call's.
    if (refresh && error instanceof ApiError && error.kind === "not_found")
      deps.textCache?.delete(key);
    throw error;
  }
  // Keep only what later pages need (not the outline of a successful read).
  // Duplicate matches keep their entry (for the note) but not their text, which can be large.
  const rendered: Rendered =
    doc.found === null
      ? doc
      : { ...doc, outline: [], matches: doc.matches.map((m) => ({ entry: m.entry, text: "" })) };
  tracker.record(deps.now(), nextMark());
  // A provision that was not found is not kept, and nor is a read that failed part-way: it may
  // have missed a later, live provision with the same label.
  if (doc.found !== null && !doc.incomplete) {
    // The lifetime comes from configuration, with the defaults where none was given.
    const { textMs } = deps.cacheLifetimes ?? cacheLifetimes();
    deps.textCache?.set(key, rendered, textMs);
  } else if (refresh) {
    // A refresh that cannot be kept still ends the copy it was asked to replace.
    deps.textCache?.delete(key);
  }
  return rendered;
}

/**
 * The note for a repealed match. A repealed section is a marker with no text. A repealed part,
 * subpart or schedule can still hold text, so it is only said to be marked repealed.
 */
function repealedNote(kind: "section" | "schedule" | "part" | "subpart"): string {
  return kind === "section"
    ? "This provision has been repealed; only a marker remains in this version."
    : `This ${kind} is marked repealed.`;
}

/**
 * The warning for text from XML that stopped being readable part-way. By label, a later
 * provision with the same label may have been missed. By ID that cannot happen (one element has
 * the ID), so the warning is about the text only.
 */
function incompleteNote(selector: Selector, repealed: boolean): string {
  if (selector.id !== undefined) {
    return "The official XML of this version could not be read to the end, so this text may be incomplete. Try again, or check the version on legislation.govt.nz.";
  }
  return repealed
    ? "The official XML of this version could not be read to the end. What was found is a repealed marker, but a live provision with the same label later in the document may have been missed, so do not rely on this provision being repealed. Try again, or check the version on legislation.govt.nz."
    : "The official XML of this version could not be read to the end, so this text may be incomplete, or a later provision with the same label may have been missed. Try again, or check the version on legislation.govt.nz.";
}

function nonNull<T>(value: T | null): T[] {
  return value === null ? [] : [value];
}
const MAX_MAX_CHARS = 50_000;

/**
 * The note on every result that carries defined_terms (owner decision on #182, 20 and 21 December
 * 2026).
 *
 * @internal Exported for tests.
 */
export const DEFINED_TERMS_NOTE =
  'defined_terms is the list of defined terms that the official XML attaches to this provision (the website shows it as "Defined in this Act"). The list is an interpretation aid as published, it may be incomplete, and a term not listed can still be defined. definition_id is the definition paragraph and provision_id the provision that holds the definition; both are null where the link in the list does not lead to a definition in this version, and definition_id is also null where the term is defined in the body of a provision, not in a definition paragraph. Use get_definition to read a definition.';

/** The note when the XML gives no list for the provision. */
const NO_LIST_NOTE = "The official XML gives no list of defined terms for this provision.";

/** The terms of a rendering, with where each is defined, for defined_terms. */
async function definedTerms(
  terms: TermLinks,
  deps: ToolDeps,
  versionId: string,
  refresh: boolean,
  signal: AbortSignal,
  tracker: FetchTracker,
): Promise<{ readonly list: z.output<typeof DefinedTermSchema>[]; readonly notes: string[] }> {
  const notes = [DEFINED_TERMS_NOTE];
  if (terms.links.length === 0) return { list: [], notes: [...notes, NO_LIST_NOTE] };
  // Only links with an ID are looked up, and only when there is a list: no download otherwise.
  const { targets, incomplete } = await definitionTargets(
    deps,
    versionId,
    refresh,
    signal,
    tracker,
  );
  const list = terms.links.map(({ term, href }) => {
    const target = href === null ? undefined : targets.get(href);
    return {
      term: cleanText(term),
      definition_id: provisionIdOf(target?.definitionId ?? null),
      provision_id: provisionIdOf(target?.provisionId ?? null),
    };
  });
  if (terms.truncated) {
    notes.push(
      `defined_terms lists the first ${String(MAX_TERM_LINKS)} distinct terms of this text's lists; the rest are left out.`,
    );
  }
  if (incomplete) {
    notes.push(
      "The official XML of this version could not be read to the end, so a definition that was not reached shows as null. Try again, or use get_definition.",
    );
  }
  return { list, notes };
}

/**
 * How a reader can tell that two pages were cut from different renderings (a refresh by
 * another call, an expired or evicted copy, or no cache, between the pages).
 *
 * @internal Exported for tests.
 */
export const SAME_TOTAL_HINT =
  "total_chars is the same on every page of one reading: if it changes between pages, the text has changed, so start again from offset 0.";

const InputSchema = z
  .strictObject({
    ...VersionSelectorShape,
    ...ProvisionShape,
    include_history: z
      .boolean()
      .optional()
      .describe("Include amendment history notes (default false)."),
    include_defined_terms: z
      .boolean()
      .optional()
      .describe(
        'Also return defined_terms, the list of defined terms that the official XML attaches to the provision (the website\'s "Defined in this Act"), on the first page only (default false). Mostly found in the Income Tax Act 2007.',
      ),
    max_chars: z
      .number()
      .int()
      .min(1000)
      .max(MAX_MAX_CHARS)
      .optional()
      .describe(`Characters of text to return (default ${String(DEFAULT_MAX_CHARS)}).`),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "Character offset to continue from. To continue, pass the continue_with arguments from the previous page, so every page comes from the same version and provision.",
      ),
  })
  .superRefine((args, ctx) => {
    refineSelector(args, ctx);
    refineProvision(args, ctx);
  });

const DefinedTermSchema = z.object({
  term: z.string().describe("The term as the list gives it."),
  definition_id: z
    .string()
    .nullable()
    .describe(
      "ID of the definition paragraph that holds the definition, as get_definition gives it. Null if the link does not lead to a definition in this version, or the term is defined in the body of a provision.",
    ),
  provision_id: z
    .string()
    .nullable()
    .describe(
      "ID of the provision that holds the definition: pass it to get_provision_text. Null if the link does not lead to a definition in this version.",
    ),
});

const OutputSchema = z.object({
  ...VersionInfoShape,
  title: z.string(),
  permalink: PermalinkSchema,
  provision: ProvisionInfoSchema,
  text: z.string(),
  offset: z.number().int(),
  next_offset: z
    .number()
    .int()
    .nullable()
    .describe("Offset of the next page, or null if this is the end."),
  continue_with: z
    .object({
      version_id: z.string(),
      offset: z.number().int(),
      max_chars: z.number().int(),
      section: z.string().optional(),
      schedule: z.string().optional(),
      part: z.string().optional(),
      subpart: z.string().optional(),
      provision_id: z.string().optional(),
      include_history: z.boolean().optional(),
    })
    .nullable()
    .describe(
      `Arguments for the next page: pass exactly these (version_id in place of work_id and as_at), so every page comes from the same version and the same provision. Null at the end. ${SAME_TOTAL_HINT}`,
    ),
  total_chars: z
    .number()
    .int()
    .describe(
      "Length of the whole provision text, in characters. The same on every page of one reading.",
    ),
  defined_terms: z
    .array(DefinedTermSchema)
    .optional()
    .describe(
      "Only with include_defined_terms, on the first page (offset 0): the provision's listed defined terms, de-duplicated, in the order listed. An interpretation aid as published: see notes.",
    ),
  notes: z.array(z.string()),
});

export const getProvisionText = defineTool({
  name: "get_provision_text",
  title: "Text of a provision",
  description: [
    "Get the text of one section, a clause in a schedule, or a whole schedule (or, by its ID, a whole part or subpart) from the official XML.",
    "Choose the version with work_id (+ as_at, default today in New Zealand) or version_id. Labels come from get_table_of_contents.",
    "In place of the labels you can give provision_id (a DLM or LMS ID from get_table_of_contents or an earlier result): it picks one provision exactly, also where a label repeats, and can select a whole part or subpart.",
    "The result's provision gives that ID with two links: provision_permalink (dated: cite this) and latest_url (an address that PCO says the website redirects to the newest version that contains the provision).",
    "Long text is paged: continue with the continue_with arguments from the previous page, so all pages come from one version and provision. For the meaning of a defined term, use get_definition instead of reading a definitions section.",
    SAME_TOTAL_HINT,
    "Repealed provisions are marked [Repealed]; quoted words appear in quotation marks.",
  ].join(" "),
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
  annotations: READ_ONLY_API_TOOL,
  async run(args, deps, signal) {
    // Before any request: an ID that is not in the ID format is refused here too.
    const selector = selectorOf(args);
    const tracker = new FetchTracker();
    const selected = await selectVersion(args, deps, signal, tracker);
    const { record } = selected;
    const doc = await readCached(deps, record.version_id, selector, args, signal, tracker);
    if (doc.found === null || doc.text === null) {
      if (selector.id !== undefined) {
        throw new ToolInputError(idNotFound(selector.id, [record.version_id]));
      }
      const what = describeTarget(args.section, args.schedule);
      const scoped = args.part !== undefined || args.subpart !== undefined;
      const where = scoped ? ` within ${describeScope(args.part, args.subpart)}` : "";
      const hint =
        args.section === undefined
          ? ""
          : ` Labels near "${args.section}"${scoped ? " anywhere in the document" : ""}: ${suggestLabels(doc.outline, args.section).join(", ") || "none"}.`;
      throw new ToolInputError(
        `${what} was not found${where} in ${record.version_id}.${scopeHint(doc.outline, args.part, args.subpart)}${hint} Use get_table_of_contents to see the labels.`,
      );
    }

    const maxChars = args.max_chars ?? DEFAULT_MAX_CHARS;
    // Cut points never split a character; max_chars >= 1000, so a page is never empty.
    const { start: offset, end } = pageBounds(doc.text, args.offset ?? 0, maxChars);
    // Opt-in only, and on the first page only: without the flag the result is unchanged.
    const wantTerms = args.include_defined_terms === true;
    const terms =
      wantTerms && offset === 0
        ? await definedTerms(
            doc.terms,
            deps,
            record.version_id,
            args.refresh === true,
            signal,
            tracker,
          )
        : null;
    return {
      ...versionInfo(record),
      title: cleanText(doc.title === "" ? record.title : doc.title),
      permalink: permalink(record.version_id),
      provision: provisionInfo(doc.found, record.version_id),
      text: doc.text.slice(offset, end),
      offset,
      next_offset: end < doc.text.length ? end : null,
      // refresh is not carried forward: the next page should reuse this rendering, not
      // download the whole document again.
      continue_with:
        end < doc.text.length
          ? {
              version_id: record.version_id,
              offset: end,
              max_chars: maxChars,
              // The same selector as this page: the ID alone, or the labels.
              ...(selector.id === undefined
                ? {
                    ...(args.section === undefined ? {} : { section: args.section }),
                    ...(args.schedule === undefined ? {} : { schedule: args.schedule }),
                    ...(args.part === undefined ? {} : { part: args.part }),
                    ...(args.subpart === undefined ? {} : { subpart: args.subpart }),
                  }
                : { provision_id: selector.id }),
              ...(args.include_history === true ? { include_history: true } : {}),
            }
          : null,
      total_chars: doc.text.length,
      ...(terms === null ? {} : { defined_terms: terms.list }),
      notes: [
        TEXT_SOURCE_NOTE,
        ...selected.notes,
        ...(terms?.notes ?? []),
        ...(wantTerms && offset > 0
          ? ["defined_terms is given on the first page only (offset 0)."]
          : []),
        // After a part-read by label, "repealed" is not stated flatly: the marker may not be the
        // whole story. By ID it is: the marker is on the one element that has the ID.
        ...(doc.found.repealed && (!doc.incomplete || selector.id !== undefined)
          ? [repealedNote(doc.found.kind)]
          : []),
        ...nonNull(duplicatesNote(doc.matches, doc.found)),
        ...(doc.incomplete ? [incompleteNote(selector, doc.found.repealed)] : []),
        // A later page chosen by date could come from a newer version than the first page.
        ...(offset > 0 && args.version_id === undefined
          ? [
              end < doc.text.length
                ? `This page was chosen by date (${record.version_id}). To keep every page on one version, continue with version_id ${record.version_id} (continue_with gives it), and check it matches your first page.`
                : `This page was chosen by date (${record.version_id}); check it matches your first page's version_id.`,
            ]
          : []),
        // A refreshed later page is cut from a new rendering, which may not be the one the
        // earlier pages were cut from.
        ...(args.refresh === true && offset > 0
          ? [
              "This page was read from a fresh copy of the provision (refresh: true), which may not be the copy the earlier page came from. If total_chars differs from the earlier page, the text has changed: start again from offset 0.",
            ]
          : []),
        ...cacheNotes(tracker, deps.now()),
      ],
    };
  },
});
