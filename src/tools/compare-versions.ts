/** compare_versions: what changed in one provision between two versions or dates. */
import { z } from "zod";
import { FetchTracker } from "../api/cache.js";
import { readLegislation, type ReadResult } from "../text/document.js";
import { safeCut } from "../text/slice.js";
import { diffLines, formatDiff } from "../text/diff.js";
import { RefreshSchema, VersionIdSchema, WorkIdSchema } from "../domain/schemas.js";
import {
  cacheNotes,
  defineTool,
  READ_ONLY_API_TOOL,
  ToolInputError,
  type ToolDeps,
} from "./shared.js";
import {
  describeScope,
  describeTarget,
  scopeHint,
  provisionInfo,
  ProvisionInfoSchema,
  ProvisionShape,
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
    if (args.section === undefined && args.schedule === undefined) {
      ctx.addIssue({ code: "custom", message: "Provide section, schedule, or both." });
    }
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

const SideSchema = z.object({ ...VersionInfoShape, found: z.boolean() });

const OutputSchema = z.object({
  work_id: z.string(),
  provision: ProvisionInfoSchema,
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
  target: {
    section?: string | undefined;
    schedule?: string | undefined;
    part?: string | undefined;
    subpart?: string | undefined;
  },
  signal: AbortSignal,
): Promise<ReadResult> {
  return readLegislation(deps.xml(versionId, signal), { target });
}

export const compareVersions = defineTool({
  name: "compare_versions",
  title: "Compare a provision across versions",
  description: [
    "Show what changed in one section, schedule clause or schedule between two versions of a work, as a line diff.",
    "Give the earlier version by from_as_at or from_version_id, and the later by to_as_at or to_version_id (default today in New Zealand).",
    "Useful for 'what changed since' questions; it compares consolidated text, so check amending Acts for commencement and application details.",
    "Two versions with the same date can be compared by version_id, in either order.",
  ].join(" "),
  inputSchema: InputSchema,
  outputSchema: OutputSchema,
  annotations: READ_ONLY_API_TOOL,
  async run(args, deps, signal) {
    // One tracker for both sides: the note gives the oldest cached part of the whole result,
    // and what one side fetches during this call is not a cached part when the other reads it.
    const tracker = new FetchTracker(deps.now());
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
    const what = describeTarget(args.section, args.schedule);
    const same = fromId === toId;
    const sameDate = !same && order === 0;

    const target = {
      section: args.section,
      schedule: args.schedule,
      part: args.part,
      subpart: args.subpart,
    };
    const before = await readSide(deps, fromId, target, signal);
    const after = same ? before : await readSide(deps, toId, target, signal);
    const found = after.found ?? before.found;
    if (found === null) {
      throw new ToolInputError(
        `${what} was not found${args.part === undefined && args.subpart === undefined ? "" : ` within ${describeScope(args.part, args.subpart)}`} in either version.${scopeHint(after.outline, args.part, args.subpart)} Use get_table_of_contents to see the labels.`,
      );
    }
    if (same)
      notes.push("Both dates resolve to the same version, so nothing changed between them.");
    if (sameDate)
      notes.push(
        `Both versions have the same date (${fromId} and ${toId}). A letter after the date is added to keep IDs unique and is not a reliable sign of which version came first, so read the diff as the differences between the two, not as a change over time.`,
      );
    if (before.found === null)
      notes.push(
        sameDate
          ? `${what} is in ${toId} but not in ${fromId}.`
          : `${what} does not exist in the earlier version (it was added).`,
      );
    if (after.found === null)
      notes.push(
        sameDate
          ? `${what} is in ${fromId} but not in ${toId}.`
          : `${what} does not exist in the later version (it was repealed or renumbered).`,
      );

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
      provision: provisionInfo(found),
      from: { ...versionInfo(from.record), found: before.found !== null },
      to: { ...versionInfo(to.record), found: after.found !== null },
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
