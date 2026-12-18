/**
 * Choosing a version: directly by version_id, or the version of a work as at a date.
 * Shared by get_legislation and the text tools so every tool reads "as at" the same way.
 */
import { z } from "zod";
import { FetchTracker } from "../api/cache.js";
import type { LegislationClient, VersionRecord } from "../api/client.js";
import { MAX_PER_PAGE, RefreshSchema, VersionIdSchema, WorkIdSchema } from "../domain/schemas.js";
import type { Logger } from "../logger.js";
import { suffixOf, ToolInputError, versionDate } from "./shared.js";

/** Bound on version-history pages scanned for as_at (100 versions per page). */
const MAX_HISTORY_PAGES = 20;
/**
 * When a scan uses a page that was cached before the tool call started, all the pages it uses
 * must have been fetched within this long of each other. Further apart, the cached page is from
 * an earlier time than the rest, so together they may not describe one list.
 */
const MAX_PAGE_SKEW_MS = 60_000;

/** Input fields that pick a version. Combine with {@link refineSelector}. */
export const VersionSelectorShape = {
  work_id: WorkIdSchema.optional(),
  version_id: VersionIdSchema.optional(),
  as_at: z.iso
    .date()
    .optional()
    .describe(
      "Date (YYYY-MM-DD): use the version as at this date. Only with work_id. Defaults to today in New Zealand.",
    ),
  refresh: RefreshSchema,
};

interface SelectorArgs {
  readonly work_id?: string | undefined;
  readonly version_id?: string | undefined;
  readonly as_at?: string | undefined;
  /** Use nothing fetched before this tool call started: ask the API, and replace the copies. */
  readonly refresh?: boolean | undefined;
}

/** Cross-field rules for {@link VersionSelectorShape}. */
export function refineSelector(args: SelectorArgs, ctx: z.RefinementCtx): void {
  if ((args.work_id === undefined) === (args.version_id === undefined)) {
    ctx.addIssue({ code: "custom", message: "Provide exactly one of work_id or version_id." });
  }
  if (args.as_at !== undefined && args.version_id !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["as_at"],
      message: "as_at only applies with work_id (a version_id already fixes the date).",
    });
  }
}

export interface Selected {
  readonly record: VersionRecord;
  /** The as-at date used, or null when chosen by version_id. */
  readonly asAt: string | null;
  /** Whether this is the newest version, or null when unknown (chosen by version_id). */
  readonly isLatest: boolean | null;
  readonly notes: string[];
}

/**
 * Fixed tie-break between versions that share a date: the higher letter wins
 * ("" < "A" < "B" < ... < "Z" < "AA"). We do not read this as an order in time: a letter is
 * added to keep IDs unique (docs/api-notes.md), and is not a reliable sign of which version is
 * later. The rule exists so the choice is the same whatever order the API lists the versions
 * in. The lettered version is preferred because, while a version is being replaced, the copy
 * without the letter is the one about to be deleted.
 */
function preferredSuffix(a: string, b: string): boolean {
  return a.length !== b.length ? a.length > b.length : a > b;
}

/**
 * Orders two version_ids by their dates: negative if `a` is earlier, positive if later, 0 if
 * they share a date. Letters after the date are ignored: they do not say which came first.
 */
export function compareVersionDates(a: string, b: string): number {
  const [dateA, dateB] = [versionDate(a) ?? "", versionDate(b) ?? ""];
  if (dateA === dateB) return 0;
  return dateA < dateB ? -1 : 1;
}

interface Scan {
  /** The newest version, by the tie-break. Undefined if no version could be read. */
  readonly latestId: string | undefined;
  /** The oldest version reached. */
  readonly earliest: string | undefined;
  readonly scanned: number;
  /** The newest date on or before as_at, and every version with that date. */
  readonly chosenDate: string | undefined;
  readonly sameDay: readonly VersionRecord[];
  /** True if the last page was read. */
  readonly exhausted: boolean;
  /** True if a version older than chosenDate was seen, so the same-date group is complete. */
  readonly leftDate: boolean;
  /**
   * False if the pages may not describe one list: their totals differed, or (on a first read
   * that used a cached page) they were fetched more than MAX_PAGE_SKEW_MS apart.
   */
  readonly consistent: boolean;
  /** When each page used was fetched; a page fetched before the tool call started was cached. */
  readonly pages: FetchTracker;
}

/**
 * Scans a work's versions newest-first. Once a version dated on or before as_at is found, it
 * collects every version with that same date (possibly spilling onto the next page).
 *
 * The pages must describe one list. Each page is fetched, and cached, on its own, so a version
 * published between two pages (or between the times two cached pages were fetched) shifts every
 * older version down one place: a version can then be missed, or seen twice. Two checks:
 *
 *  - The pages' `total`s. A changed total shows a change between two pages.
 *  - The pages' fetch times, on a first read that used at least one cached page (one fetched
 *    before the tool call started). If the pages used were fetched more than MAX_PAGE_SKEW_MS
 *    apart, the cached page is from an earlier time than the rest, so they are not trusted to
 *    be one list, whatever their totals say. A scan whose pages were all fetched during the
 *    tool call (by this scan, or by an earlier step such as the other side of a comparison) is
 *    not judged by how long that took: a slow read is not a changed list.
 *
 * A first read stops at the first failed check, and the caller reads again (`final`): see
 * selectVersion. A final read uses no page from before the tool call, so only its totals can
 * fail; it carries on regardless and reports a mismatch. What is left undetected: a change
 * that leaves the total the same (one version added and another deleted) between two pages
 * fetched live, or between a cached page and a live one fetched within MAX_PAGE_SKEW_MS of
 * each other.
 */
async function scanHistory(
  workId: string,
  asAt: string,
  { client, logger }: { client: LegislationClient; logger: Logger },
  signal: AbortSignal,
  /** Use a cached page only if it was stored after this mark (undefined: any cached page). */
  storedAfter: number | undefined,
  /** The mark at which the tool call started: a page stored before it counts as cached. */
  callStarted: number,
  final: boolean,
): Promise<Scan> {
  let newestDate: string | undefined;
  let latestId: string | undefined;
  let earliest: string | undefined;
  let scanned = 0;
  let chosenDate: string | undefined;
  const sameDay: VersionRecord[] = [];
  let exhausted = false;
  let leftDate = false;
  let total: number | undefined;
  let consistent = true;
  const pages = new FetchTracker(callStarted);
  for (let page = 1; page <= MAX_HISTORY_PAGES; page += 1) {
    const response = await client.listVersions(
      { work_id: workId, sort: "desc", page, per_page: MAX_PER_PAGE },
      { signal, storedAfter, tracker: pages },
    );
    total ??= response.total;
    const agesDiffer = pages.oldestCached !== undefined && pages.spreadMs > MAX_PAGE_SKEW_MS;
    if (response.total !== total || agesDiffer) {
      consistent = false;
      if (!final) break;
    }
    for (const version of response.results) {
      scanned += 1;
      const date = versionDate(version.version_id);
      if (date === null) {
        logger.warn("skipping version with unparseable date", { version_id: version.version_id });
        continue;
      }
      earliest = version.version_id;
      newestDate ??= date;
      if (
        date === newestDate &&
        (latestId === undefined ||
          preferredSuffix(suffixOf(version.version_id), suffixOf(latestId)))
      ) {
        latestId = version.version_id;
      }
      if (chosenDate === undefined && date <= asAt) chosenDate = date;
      if (chosenDate !== undefined) {
        if (date !== chosenDate) {
          leftDate = true;
          break;
        }
        // A list that changed part-way can show one version on two pages.
        if (!sameDay.some((seen) => seen.version_id === version.version_id)) sameDay.push(version);
      }
    }
    const lastPage =
      response.results.length === 0 ||
      page * (response.per_page ?? response.results.length) >= response.total;
    if (lastPage) exhausted = true;
    if (leftDate || lastPage) break;
  }
  return {
    latestId,
    earliest,
    scanned,
    chosenDate,
    sameDay,
    exhausted,
    leftDate,
    consistent,
    pages,
  };
}

/**
 * Picks a version per the selector. Notes explain any defaults or ambiguity. `tracker` belongs
 * to the tool call: it records when each response used was fetched, and its start is the
 * call's. With `args.refresh`, nothing stored before the call started is used, so every read
 * asks the API unless an earlier step of the same call already did.
 */
export async function selectVersion(
  args: SelectorArgs,
  deps: { client: LegislationClient; logger: Logger; today: () => string },
  signal: AbortSignal,
  tracker: FetchTracker,
): Promise<Selected> {
  const notes: string[] = [];
  const storedAfter = args.refresh === true ? tracker.started : undefined;
  if (args.version_id !== undefined) {
    const record = await deps.client.getVersion(args.version_id, {
      signal,
      storedAfter,
      tracker,
    });
    return { record, asAt: null, isLatest: null, notes };
  }
  const workId = args.work_id;
  if (workId === undefined) {
    // Unreachable through MCP (the input schema requires one identifier); kept for direct callers.
    throw new ToolInputError("Provide exactly one of work_id or version_id.");
  }
  const asAt = args.as_at ?? deps.today();
  if (args.as_at === undefined) notes.push(`as_at defaulted to today in New Zealand (${asAt}).`);

  // If several versions share the chosen date, we do not assume which is later: one is picked by
  // a fixed tie-break (preferredSuffix) and a note names them all. "Latest" uses the same
  // tie-break on the newest date, so API ordering cannot change either.
  let scan = await scanHistory(workId, asAt, deps, signal, storedAfter, tracker.started, false);
  if (!scan.consistent) {
    // Read again, from the API, every page that was cached before this tool call started. The
    // pages fetched during the call are reused (they are as new as anything a second request
    // would bring), unless every page used was: then they disagreed among themselves, and all
    // are read again.
    const usedCache = scan.pages.oldestCached !== undefined;
    const reread = usedCache ? tracker.started : Infinity;
    scan = await scanHistory(workId, asAt, deps, signal, reread, tracker.started, true);
  }
  // Only the scan that is used counts towards the age of the result.
  tracker.absorb(scan.pages);
  // Still inconsistent after the second read: say so, on a result or an error.
  const changed = scan.consistent
    ? ""
    : ` The version list of ${workId} changed while it was being read, so this may be out of date. Try again in a minute.`;
  if (!scan.consistent) notes.push(changed.trim());
  const { latestId, earliest, scanned, chosenDate, sameDay, exhausted, leftDate } = scan;

  const first = sameDay[0];
  if (first !== undefined) {
    let chosen = first;
    for (const candidate of sameDay) {
      if (preferredSuffix(suffixOf(candidate.version_id), suffixOf(chosen.version_id)))
        chosen = candidate;
    }
    if (sameDay.length > 1) {
      notes.push(
        `Several versions share the date ${String(chosenDate)} (${sameDay.map((v) => v.version_id).join(", ")}). A letter after the date is added to keep IDs unique and is not a reliable sign of which version is later, so ${chosen.version_id} was used by a fixed rule (the highest letter). If the difference matters, read the others by version_id, or compare them with compare_versions.`,
      );
    }
    if (!exhausted && !leftDate) {
      notes.push(
        `The version history was only scanned to ${String(scanned)} versions, so more versions dated ${String(chosenDate)} may exist. Check with list_versions.`,
      );
    }
    return { record: chosen, asAt, isLatest: chosen.version_id === latestId, notes };
  }

  if (latestId === undefined) {
    throw new ToolInputError(`No versions were found for ${workId}.${changed}`);
  }
  if (!exhausted) {
    throw new ToolInputError(
      `Searched the newest ${String(scanned)} versions of ${workId} without reaching ${asAt}. Use list_versions with sort=asc to find older versions, then get_legislation with that version_id.${changed}`,
    );
  }
  throw new ToolInputError(
    `No version of ${workId} is dated on or before ${asAt}. The earliest version is ${String(earliest)}; use a later as_at.${changed}`,
  );
}
