/**
 * compare_versions: what changed in one provision between two versions or dates. The provision
 * is chosen by label, or by its DLM or LMS ID, which is looked for in both versions whatever
 * its label is in each.
 */
import { z } from "zod";
import { FetchTracker } from "../api/cache.js";
import {
  readLegislation,
  type MatchedEntry,
  type ReadResult,
  type Target,
} from "../text/document.js";
import { safeCut } from "../text/slice.js";
import { diffLines, formatDiff } from "../text/diff.js";
import { RefreshSchema, VersionIdSchema, WorkIdSchema } from "../domain/schemas.js";
import {
  cacheNotes,
  defineTool,
  provisionIdOf,
  provisionLinks,
  READ_ONLY_API_TOOL,
  ToolInputError,
  type ToolDeps,
} from "./shared.js";
import {
  describeEnclosing,
  describeEntry,
  describeScope,
  describeTarget,
  idNotFound,
  scopeHint,
  provisionInfo,
  ProvisionInfoSchema,
  ProvisionShape,
  refineProvision,
  selectorOf,
  TEXT_SOURCE_NOTE,
  versionInfo,
  VersionInfoShape,
} from "./text-common.js";
import { compareVersionDates, selectVersion } from "./versions.js";

const MAX_DIFF_CHARS = 30_000;

const InputSchema = z
  .strictObject({
    work_id: WorkIdSchema.describe("The work to compare, from search_legislation."),
    ...ProvisionShape,
    from_as_at: z.iso.date().optional().describe("Earlier date (YYYY-MM-DD)."),
    from_version_id: VersionIdSchema.optional().describe("Or: the earlier version exactly."),
    to_as_at: z.iso
      .date()
      .optional()
      .describe("Later date (YYYY-MM-DD). Defaults to today in New Zealand."),
    to_version_id: VersionIdSchema.optional().describe("Or: the later version exactly."),
    refresh: RefreshSchema,
  })
  .superRefine((args, ctx) => {
    refineProvision(args, ctx);
    if ((args.from_as_at === undefined) === (args.from_version_id === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "Provide exactly one of from_as_at or from_version_id.",
      });
    }
    if (args.to_as_at !== undefined && args.to_version_id !== undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Provide at most one of to_as_at or to_version_id.",
      });
    }
    if (
      args.from_as_at !== undefined &&
      args.to_as_at !== undefined &&
      args.from_as_at > args.to_as_at
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["from_as_at"],
        message: `from_as_at (${args.from_as_at}) is later than to_as_at (${args.to_as_at}); swap them: "from" is the earlier date.`,
      });
    }
    for (const field of ["from_version_id", "to_version_id"] as const) {
      const id = args[field];
      if (id !== undefined && !id.startsWith(`${args.work_id}_`)) {
        ctx.addIssue({
          code: "custom",
          path: [field],
          message: `${field} must be a version of ${args.work_id}.`,
        });
      }
    }
  });

const SideSchema = z.object({
  ...VersionInfoShape,
  found: z.boolean().describe("Whether the provision is in this version."),
  provision_id: z
    .string()
    .nullable()
    .describe(
      "The DLM or LMS ID of the provision found in this version; null if it was not found or has no ID. If from and to give different IDs, or only one gives an ID, the IDs do not show that the two are the same provision (see notes).",
    ),
  provision_permalink: z
    .string()
    .nullable()
    .describe(
      "Dated legislation.govt.nz link to the provision in this version (use it in citations). Null if provision_id is null, and for agency-published records.",
    ),
});

const OutputSchema = z.object({
  work_id: z.string(),
  provision: ProvisionInfoSchema.describe(
    "The provision as it is in the later (to) version, or in the earlier (from) version if the later does not have it. Its provision_permalink points into that version; its latest_url is not tied to a version. Each side's own ID and dated link are in from and to.",
  ),
  from: SideSchema,
  to: SideSchema,
  same_version: z.boolean(),
  changed: z.boolean(),
  lines_added: z
    .number()
    .int()
    .describe("Lines added across the whole comparison, including any left out of a cut diff."),
  lines_removed: z
    .number()
    .int()
    .describe("Lines removed across the whole comparison, including any left out of a cut diff."),
  diff: z
    .string()
    .describe(
      'Changed lines only: "- " removed, "+ " added, "  " two lines of context, "…" between separate changes. Empty if nothing changed.',
    ),
  diff_truncated: z
    .boolean()
    .describe(
      'True if the diff was cut to keep the result small, usually at a line boundary; a line cut part-way ends with "[line cut]". See notes.',
    ),
  notes: z.array(z.string()),
});

async function readSide(
  deps: ToolDeps,
  versionId: string,
  target: Target,
  signal: AbortSignal,
): Promise<ReadResult> {
  return readLegislation(deps.xml(versionId, signal), { target });
}

/** One side's part of the output: whether the provision is there, and its own ID and link. */
function sideInfo(
  versionId: string,
  doc: ReadResult,
): { found: boolean; provision_id: string | null; provision_permalink: string | null } {
  const links = provisionLinks(versionId, doc.found === null ? null : doc.found.id);
  return {
    found: doc.found !== null,
    provision_id: links.provision_id,
    provision_permalink: links.provision_permalink,
  };
}

/**
 * For a comparison by label where `missing` has nothing under the label (or nothing in the part
 * or subpart asked for): says so if the element found on the other side (by its ID, `id`) is in
 * `missing` somewhere else. A side with no match was read to the end, so its outline is
 * complete. A section of the body is given with the parts around it, so that the hint does not
 * contradict a search that was narrowed to another part. "" if there is nothing to say.
 */
function elsewhereHint(missing: ReadResult, id: string | null, versionId: string): string {
  if (id === null) return "";
  const entry = missing.outline.find(
    (e): e is MatchedEntry => e.id === id && e.kind !== "crosshead",
  );
  if (entry === undefined) return "";
  const inBody = entry.kind === "section" && entry.schedule === null && entry.within.length > 0;
  const home = inBody ? ` (in ${entry.within.map(describeEnclosing).join(" > ")})` : "";
  return ` The same ID (${id}) is in ${versionId} as ${describeEntry(entry)}${home}, so the provision may have been renumbered or moved: repeat the comparison with provision_id ${id} to follow it.`;
}

/** The two readings of a comparison, and what its notes need to name them. */
interface Sides {
  /** How the request names the provision: "section 5", or "The provision with the ID ...". */
  readonly what: string;
  readonly before: ReadResult;
  readonly after: ReadResult;
  /** The provision as found: in the later version if it is there, otherwise the earlier. */
  readonly found: MatchedEntry;
  readonly fromId: string;
  readonly toId: string;
  /** True when the two versions are different but share a date, so neither is "earlier". */
  readonly sameDate: boolean;
  /** The part or subpart a label search was narrowed to ("part 2"), or "" if none. */
  readonly scope: string;
}

/**
 * Notes for a comparison by label. A side with nothing under the label is reported as before,
 * unless the other side's ID is in it somewhere else: then the note says where the search
 * looked ("under that label", or within the part or subpart given) and points to the ID, in
 * place of saying the provision was added or repealed. Where both sides have the label, their
 * IDs are compared, so that text under one label is not passed off as one provision when the
 * IDs do not say so.
 */
function labelNotes({ what, before, after, fromId, toId, sameDate, scope }: Sides): string[] {
  const idIn = (id: string | null, versionId: string): string =>
    id === null ? `no ID in ${versionId}` : `the ID ${id} in ${versionId}`;
  const looked = scope === "" ? "under that label" : `within ${scope}`;
  /** The note for the side that has no match: `lacks`, the earlier or later of the two. */
  const missing = (
    doc: ReadResult,
    otherId: string | null,
    has: string,
    lacks: string,
    side: "earlier" | "later",
    reason: string,
  ): string => {
    const hint = elsewhereHint(doc, otherId, lacks);
    if (hint === "") {
      return sameDate
        ? `${what} is in ${has} but not in ${lacks}.`
        : `${what} does not exist in the ${side} version (${reason}).`;
    }
    return `${sameDate ? `${what} is in ${has} but not in ${lacks} ${looked}.` : `${what} does not exist in the ${side} version ${looked}.`}${hint}`;
  };
  const notes: string[] = [];
  const idBefore = before.found === null ? null : provisionIdOf(before.found.id);
  const idAfter = after.found === null ? null : provisionIdOf(after.found.id);
  if (before.found === null) {
    notes.push(missing(before, idAfter, toId, fromId, "earlier", "it was added"));
  }
  if (after.found === null) {
    notes.push(missing(after, idBefore, fromId, toId, "later", "it was repealed or renumbered"));
  }
  if (before.found !== null && after.found !== null && idBefore !== idAfter) {
    notes.push(
      `${what} has ${idIn(idBefore, fromId)} and ${idIn(idAfter, toId)}, so the IDs do not show that it is the same provision in both versions. The diff compares the text under this label in each.`,
    );
  }
  return notes;
}

/**
 * Notes for a comparison by ID. Where both versions have the ID but describe it differently (its
 * label, or the schedule or part it sits in), the note gives the two descriptions, which is the
 * evidence, and offers renumbering or a move as what appears to have happened; for two versions
 * of one date it gives the descriptions only, with no order in time. Where only one version has
 * the ID, the note says which, and gives no reason.
 */
function idNotes({ what, before, after, found, fromId, toId, sameDate }: Sides): string[] {
  if (before.found === null || after.found === null) {
    const [has, lacks] = before.found === null ? [toId, fromId] : [fromId, toId];
    return [`${what} is in ${has} (as ${describeEntry(found)}) but not in ${lacks}.`];
  }
  const [was, is] = [describeEntry(before.found), describeEntry(after.found)];
  if (was === is) return [];
  const inference = sameDate ? "" : ", so it appears to have been renumbered or moved";
  return [
    `${what} is ${was} in ${fromId} and ${is} in ${toId}${inference}. It is compared as one provision because its ID is the same in both.`,
  ];
}

export const compareVersions = defineTool({
  name: "compare_versions",
  title: "Compare a provision across versions",
  description: [
    "Show what changed in one section, schedule clause or schedule (or, by its ID, one part or subpart) between two versions of a work, as a line diff.",
    "Give the earlier version by from_as_at or from_version_id, and the later by to_as_at or to_version_id (default today in New Zealand).",
    "In place of the labels you can give provision_id (a DLM or LMS ID from get_table_of_contents or an earlier result): the provision is then matched by its ID in both versions, so one whose label differs between them is compared as one provision, with a note of the two labels.",
    "Useful for 'what changed since' questions; it compares consolidated text, so check amending Acts for commencement and application details.",
    "Two versions with the same date can be compared by version_id, in either order.",
  ].join(" "),
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
  annotations: READ_ONLY_API_TOOL,
  async run(args, deps, signal) {
    // Before any request: an ID that is not in the ID format is refused here too.
    const selector = selectorOf(args);
    // One tracker for both sides: the note gives the oldest cached part of the whole result,
    // and what one side fetches during this call is not a cached part when the other reads it.
    const tracker = new FetchTracker();
    const { refresh } = args;
    const from = await selectVersion(
      args.from_version_id === undefined
        ? { work_id: args.work_id, as_at: args.from_as_at, refresh }
        : { version_id: args.from_version_id, refresh },
      deps,
      signal,
      tracker,
    );
    const to = await selectVersion(
      args.to_version_id === undefined
        ? { work_id: args.work_id, as_at: args.to_as_at, refresh }
        : { version_id: args.to_version_id, refresh },
      deps,
      signal,
      tracker,
    );
    const fromId = from.record.version_id;
    const toId = to.record.version_id;
    // Refuse a reversed comparison rather than describe the history backwards (an inserted
    // provision would read as repealed). Versions that share a date are compared either way
    // round: a letter after the date does not say which came first.
    const order = compareVersionDates(fromId, toId);
    if (order > 0) {
      throw new ToolInputError(
        args.to_as_at === undefined && args.to_version_id === undefined
          ? `The "from" version (${fromId}) is later than today's version (${toId}), which "to" defaulted to. Pass a later to_as_at or to_version_id, or an earlier "from".`
          : `The "from" version (${fromId}) is later than the "to" version (${toId}). Swap them: "from" is the earlier version.`,
      );
    }
    const notes = [
      TEXT_SOURCE_NOTE,
      ...from.notes.map((note) => `From: ${note}`),
      ...to.notes.map((note) => `To: ${note}`),
    ];
    const byId = selector.id;
    const what =
      byId === undefined
        ? describeTarget(args.section, args.schedule)
        : `The provision with the ID ${byId}`;
    const same = fromId === toId;
    const sameDate = !same && order === 0;

    const before = await readSide(deps, fromId, selector.target, signal);
    const after = same ? before : await readSide(deps, toId, selector.target, signal);
    const found = after.found ?? before.found;
    if (found === null) {
      throw new ToolInputError(
        byId === undefined
          ? `${what} was not found${args.part === undefined && args.subpart === undefined ? "" : ` within ${describeScope(args.part, args.subpart)}`} in either version.${scopeHint(after.outline, args.part, args.subpart)} Use get_table_of_contents to see the labels.`
          : idNotFound(byId, same ? [fromId] : [fromId, toId]),
      );
    }
    if (same)
      notes.push("Both dates resolve to the same version, so nothing changed between them.");
    if (sameDate)
      notes.push(
        `Both versions have the same date (${fromId} and ${toId}). A letter after the date is added to keep IDs unique and is not a reliable sign of which version came first, so read the diff as the differences between the two, not as a change over time.`,
      );
    const scope = describeScope(args.part, args.subpart);
    const sides: Sides = { what, before, after, found, fromId, toId, sameDate, scope };
    notes.push(...(byId === undefined ? labelNotes(sides) : idNotes(sides)));

    if (before.incomplete || after.incomplete)
      notes.push(
        "The official XML of at least one of these versions could not be read to the end, so this comparison may be incomplete or wrong. Try again, or check the versions on legislation.govt.nz.",
      );

    const split = (text: string | null): string[] => (text === null ? [] : text.split("\n"));
    const lines = diffLines(split(before.text), split(after.text));
    if (lines === null) {
      throw new ToolInputError(
        `${what} is too long to compare line by line. Use get_provision_text on each version instead.`,
      );
    }
    const added = lines.filter((l) => l.op === "added").length;
    const removed = lines.filter((l) => l.op === "removed").length;
    const changed = added + removed > 0;
    const full = changed ? formatDiff(lines) : "";
    const truncated = full.length > MAX_DIFF_CHARS;
    // Cut at the last whole line that fits, so no line is shown half-written, unless that would
    // drop most of the room (one very long changed line): then cut inside it, never mid-character.
    const lastBreak = full.lastIndexOf("\n", MAX_DIFF_CHARS);
    const midLine = truncated && lastBreak < MAX_DIFF_CHARS / 2;
    // A line cut part-way is marked, so the visible part is never taken for the whole line.
    const diff = !truncated
      ? full
      : midLine
        ? `${full.slice(0, safeCut(full, MAX_DIFF_CHARS))} … [line cut]`
        : full.slice(0, lastBreak);
    if (truncated) {
      const whole = diff.split("\n").length - (midLine ? 1 : 0);
      const total = full.split("\n").length;
      notes.push(
        `The diff was cut to keep the result small: ${String(whole)} of ${String(total)} diff lines are shown in full${midLine ? ", and the last line shown is cut part-way (marked [line cut])" : ""}. Compare a smaller provision (a clause rather than a whole schedule), or read each version with get_provision_text. lines_added and lines_removed still count the whole comparison.`,
      );
    }
    return {
      work_id: args.work_id,
      // The links point into the version the provision was described from: the later one if it
      // is there, otherwise the earlier.
      provision: provisionInfo(found, after.found === null ? fromId : toId),
      from: { ...versionInfo(from.record), ...sideInfo(fromId, before) },
      to: { ...versionInfo(to.record), ...sideInfo(toId, after) },
      same_version: same,
      changed,
      lines_added: added,
      lines_removed: removed,
      diff,
      diff_truncated: truncated,
      // The XML of each side is downloaded on every call, so only the API lookups can be cached.
      notes: [...notes, ...cacheNotes(tracker, deps.now())],
    };
  },
});
