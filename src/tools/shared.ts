/**
 * Building blocks shared by every tool: the tool definition shape, result/error conversion,
 * and output-schema fragments (dedicated output schemas, never the API response schemas, so
 * they convert cleanly to JSON Schema).
 */
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { CacheLifetimes, FetchTracker, ResponseCache } from "../api/cache.js";
import type { LegislationClient } from "../api/client.js";
import { ApiError } from "../api/errors.js";
import {
  parseProvisionId,
  parseVersionId,
  provisionUrls,
  websiteUrl,
  type ProvisionId,
} from "../domain/ids.js";
import type { Logger } from "../logger.js";
import { safeCut } from "../text/slice.js";
import { REPOSITORY_URL } from "../version.js";
import {
  AGENCY_PUBLISHER,
  CLASSIFICATIONS,
  orList,
  LEGISLATION_STATUSES,
  LEGISLATION_TYPES,
} from "../domain/vocabulary.js";

/** Dependencies every tool handler receives. */
export interface ToolDeps {
  readonly client: LegislationClient;
  readonly logger: Logger;
  /** Today's date in New Zealand (YYYY-MM-DD); injectable for tests. */
  readonly today: () => string;
  /**
   * The current time (ms since epoch): when a rendering was made, and the age of cached
   * results. It must be the clock the client and the caches use. Injectable for tests.
   */
  readonly now: () => number;
  /** Cache of rendered provision text (absent when LEGISLATION_NZ_CACHE=off). */
  readonly textCache?: ResponseCache | undefined;
  /**
   * How long cached results are kept, from configuration (absent when LEGISLATION_NZ_CACHE=off).
   * The text cache uses its text lifetime; the server instructions state both.
   */
  readonly cacheLifetimes?: CacheLifetimes | undefined;
  /** Streams the official XML of a version (see src/text/xml-source.ts). */
  readonly xml: (versionId: string, signal: AbortSignal) => AsyncIterable<string>;
}

/** Read-only, safe-to-repeat tools that call the external Legislation API. */
export const READ_ONLY_API_TOOL = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export interface ToolDefinition<I extends z.ZodType, O extends z.ZodType> {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: I;
  readonly outputSchema: O;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
  run(args: z.output<I>, deps: ToolDeps, signal: AbortSignal): Promise<z.output<O>>;
}

/** Helper that keeps each tool's input and output types tied to its schemas. */
export function defineTool<I extends z.ZodType, O extends z.ZodType>(
  tool: ToolDefinition<I, O>,
): ToolDefinition<I, O> {
  return tool;
}

/** Structured result plus the same JSON as text (spec: SHOULD, for older clients). */
export function toResult(output: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(output) }],
    structuredContent: output,
  };
}

/** Converts a failure into a tool error the model can act on. Never leaks internals. */
export function toErrorResult(error: unknown, logger: Logger, tool: string): CallToolResult {
  if (error instanceof ApiError) {
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
  if (error instanceof ToolInputError) {
    return { isError: true, content: [{ type: "text", text: error.message }] };
  }
  logger.error("unexpected tool failure", { tool, error });
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `An unexpected error occurred in this MCP server. Please report it at ${REPOSITORY_URL}/issues.`,
      },
    ],
  };
}

/** A problem with the caller's request that schema validation cannot express. */
export class ToolInputError extends Error {
  override readonly name = "ToolInputError";
}

// ---------------------------------------------------------------------------
// Output schema fragments
// ---------------------------------------------------------------------------

export const LinksSchema = z
  .object({
    html: z.string().optional(),
    pdf: z.string().optional(),
    xml: z.string().optional(),
    pdf_original_scan: z.string().optional(),
  })
  .describe(
    "Dated links to exactly this version on legislation.govt.nz (they do not change when the law is amended). Agency-published records may link to agency websites instead.",
  );
export type Links = z.output<typeof LinksSchema>;

const KNOWN_FORMATS = ["html", "pdf", "xml", "pdf_original_scan"] as const;
const WEBSITE_FORMATS = ["html", "pdf", "xml"] as const;

/**
 * Links for a version. html/pdf/xml are rebuilt as dated legislation.govt.nz URLs where the
 * identifier allows (the API gives "/latest/" links for the newest version, which move after
 * an amendment); otherwise the API's own link is kept. First link wins for duplicates.
 */
export function linksFrom(
  formats: readonly { type: string; url: string }[],
  versionId: string,
): Links {
  const links: Record<string, string> = {};
  for (const { type, url } of formats) {
    if ((KNOWN_FORMATS as readonly string[]).includes(type) && links[type] === undefined) {
      links[type] = url;
    }
  }
  const parsed = parseVersionId(versionId);
  if (parsed.ok) {
    for (const format of WEBSITE_FORMATS) {
      const dated = websiteUrl(parsed.value, format);
      if (links[format] !== undefined && dated !== undefined) links[format] = dated;
    }
  }
  return links;
}

/** Longest API-supplied string passed through (titles, agency names). */
const MAX_TEXT_LENGTH = 500;
// eslint-disable-next-line no-control-regex -- matching control characters is the purpose
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]+/g;

/** Strips control characters and caps the length of text that came from the API. */
export function cleanText(text: string): string {
  const flat = text.replace(CONTROL_CHARS, " ").trim();
  return flat.length > MAX_TEXT_LENGTH
    ? `${flat.slice(0, safeCut(flat, MAX_TEXT_LENGTH - 1))}…`
    : flat;
}

const nullableText = z.string().nullable();

/** Classification fields, flattened so each record has the same shape whatever its type. */
export const ClassificationShape = {
  legislation_type: nullableText.describe(`${orList(LEGISLATION_TYPES)}.`),
  legislation_status: nullableText.describe(
    `Current status (today, not as at any date): ${orList(LEGISLATION_STATUSES)}.`,
  ),
  type_status: nullableText.describe(
    "Current type-specific status (today): act_status, bill_status or instrument_status, e.g. repealed.",
  ),
  category: nullableText.describe("Sub-category: act_type, bill_type or instrument_type_group."),
  classification: nullableText.describe(`${orList(CLASSIFICATIONS)}, where recorded.`),
  publisher: nullableText,
  administering_agencies: z.array(z.string()),
  agency_pilot_record: z
    .boolean()
    .describe(
      "True for agency-published records from PCO's pilot service, which may be inaccurate or incomplete.",
    ),
};

interface RawClassification {
  readonly legislation_type?: string | null | undefined;
  readonly legislation_status?: string | null | undefined;
  readonly act_type?: string | null | undefined;
  readonly act_status?: string | null | undefined;
  readonly act_classification?: string | null | undefined;
  readonly bill_type?: string | null | undefined;
  readonly bill_status?: string | null | undefined;
  readonly instrument_type_group?: string | null | undefined;
  readonly instrument_status?: string | null | undefined;
  readonly instrument_classification?: string | null | undefined;
  readonly publisher?: string | null | undefined;
  readonly administering_agencies?: readonly string[] | null | undefined;
}

export function classificationFrom(raw: RawClassification): {
  legislation_type: string | null;
  legislation_status: string | null;
  type_status: string | null;
  category: string | null;
  classification: string | null;
  publisher: string | null;
  administering_agencies: string[];
  agency_pilot_record: boolean;
} {
  return {
    legislation_type: raw.legislation_type ?? null,
    legislation_status: raw.legislation_status ?? null,
    type_status: raw.act_status ?? raw.bill_status ?? raw.instrument_status ?? null,
    category: raw.act_type ?? raw.bill_type ?? raw.instrument_type_group ?? null,
    classification: raw.act_classification ?? raw.instrument_classification ?? null,
    publisher: raw.publisher ?? null,
    administering_agencies: (raw.administering_agencies ?? []).map(cleanText),
    agency_pilot_record: raw.publisher === AGENCY_PUBLISHER,
  };
}

/** The calendar date encoded in a version_id, or null if it cannot be parsed. */
export function versionDate(versionId: string): string | null {
  const parsed = parseVersionId(versionId);
  return parsed.ok ? parsed.value.date : null;
}

export const PermalinkSchema = z
  .string()
  .nullable()
  .describe(
    "Dated legislation.govt.nz link to exactly this version (use it in citations); it does not move when the law is amended. Null for agency-published records.",
  );

/**
 * Dated website link for a version. Unlike the API's /latest/ link, it does not move when the law
 * is amended. It may stop working if a version is republished under a new ID (our reading, not
 * confirmed by PCO: see "Letters after the version date" in docs/api-notes.md).
 */
export function permalink(versionId: string): string | null {
  const parsed = parseVersionId(versionId);
  return parsed.ok ? (websiteUrl(parsed.value, "html") ?? null) : null;
}

/**
 * The DLM or LMS ID in an element's `id` attribute, or null. The XML is outside input like any
 * other, so an `id` that is not in the one ID format is never returned or put in a link.
 */
export function provisionIdOf(elementId: string | null): ProvisionId | null {
  if (elementId === null) return null;
  const parsed = parseProvisionId(elementId);
  return parsed.ok ? parsed.value : null;
}

/** Output fields that identify one provision and link to it. */
export const ProvisionLinksShape = {
  provision_id: z
    .string()
    .nullable()
    .describe(
      "The provision's DLM or LMS ID in the official XML, e.g. DLM1512304. PCO says an ID stays with its element across versions, and that DLM IDs are unique across the corpus. Pass it as provision_id to get_provision_text or compare_versions to select exactly this provision, whatever its label. Null if the XML gives it no such ID.",
    ),
  provision_permalink: z
    .string()
    .nullable()
    .describe(
      "Dated legislation.govt.nz link to this provision in exactly the version that was read: that version's permalink, then # and the provision_id (use it in citations). Null if the provision has no ID, and for agency-published records.",
    ),
  latest_url: z
    .string()
    .nullable()
    .describe(
      "PCO says legislation.govt.nz redirects this address to the newest version that contains the provision. That is website behaviour, not a documented API feature. It is not tied to one dated version, so what it shows can change. For a citation of what was read, use the dated permalink (provision_permalink). Null if the provision has no ID, and for agency-published records.",
    ),
};

/**
 * A provision's ID and the two links built from it (src/domain/ids.ts). The links are null when
 * the element has no ID, or the version has no official website address (agency-published
 * records, as for {@link permalink}).
 */
export function provisionLinks(
  versionId: string,
  elementId: string | null,
): { provision_id: string | null; provision_permalink: string | null; latest_url: string | null } {
  const id = provisionIdOf(elementId);
  const version = parseVersionId(versionId);
  const urls = id !== null && version.ok ? provisionUrls(version.value, id) : undefined;
  return {
    provision_id: id,
    provision_permalink: urls?.dated ?? null,
    latest_url: urls?.latest ?? null,
  };
}

/**
 * The letters after the date in a version_id ("" if none or unparseable). They are added to
 * keep IDs unique, and are never read as showing that another version shares the date, or
 * which version is later.
 */
export function suffixOf(versionId: string): string {
  const parsed = parseVersionId(versionId);
  return parsed.ok ? parsed.value.suffix : "";
}

/** True when a version_id has provisional (~) parts that may change. */
export function isProvisional(versionId: string): boolean {
  const parsed = parseVersionId(versionId);
  return parsed.ok ? parsed.value.provisional : false;
}

/** The parts of a moment in New Zealand (built from parts, so locale data cannot change them). */
function partsInNewZealand(
  moment: Date,
  options: Intl.DateTimeFormatOptions,
): Record<string, string> {
  const parts = new Intl.DateTimeFormat("en-NZ", {
    timeZone: "Pacific/Auckland",
    ...options,
  }).formatToParts(moment);
  return Object.fromEntries(parts.map((p) => [p.type, p.value]));
}

/** Today's date in New Zealand as YYYY-MM-DD. */
export function todayInNewZealand(now: Date = new Date()): string {
  const map = partsInNewZealand(now, { year: "numeric", month: "2-digit", day: "2-digit" });
  return `${String(map["year"])}-${String(map["month"])}-${String(map["day"])}`;
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
] as const;

/**
 * The label for New Zealand's UTC offset as Intl gives it ("GMT+13:00"): NZDT for +13:00 and
 * NZST for +12:00. Any other form is not guessed at: it gets the plain "NZ time".
 *
 * @internal Exported for tests.
 */
export function zoneLabel(offset: string | undefined): string {
  if (offset?.endsWith("+13:00") === true) return "NZDT";
  if (offset?.endsWith("+12:00") === true) return "NZST";
  return "NZ time";
}

/**
 * A moment as a date and time of day in New Zealand, e.g. "18 December 2026 at 4:10 pm NZDT".
 * The zone (NZDT in daylight saving, otherwise NZST) is worked out from the UTC offset, which
 * comes from time-zone data, not from locale data. It tells apart the two instants of the hour
 * that repeats when daylight saving ends.
 *
 * @internal Exported for tests.
 */
export function dateTimeInNewZealand(moment: Date): string {
  const map = partsInNewZealand(moment, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  });
  const hour = Number(map["hour"]);
  const month = String(MONTHS[Number(map["month"]) - 1]);
  const time = `${String(hour % 12 === 0 ? 12 : hour % 12)}:${String(map["minute"])} ${hour < 12 ? "am" : "pm"} ${zoneLabel(map["timeZoneName"])}`;
  return `${String(Number(map["day"]))} ${month} ${String(map["year"])} at ${time}`;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** "3 hours", "1 day": a count with its unit, singular or plural. */
export function countOf(count: number, unit: string): string {
  return `${String(count)} ${unit}${count === 1 ? "" : "s"}`;
}

/**
 * A rough age for a cached result, e.g. "about 3 hours ago": minutes under an hour, hours under
 * two days, then days. The unit is chosen after rounding, so it never reads "60 minutes" or
 * "48 hours". A clock set backwards gives "less than a minute ago", never a negative.
 *
 * @internal Exported for tests.
 */
export function roughAge(ageMs: number): string {
  if (ageMs < MINUTE_MS) return "less than a minute ago";
  const minutes = Math.round(ageMs / MINUTE_MS);
  if (minutes < 60) return `about ${countOf(minutes, "minute")} ago`;
  const hours = Math.round(ageMs / HOUR_MS);
  if (hours < 48) return `about ${countOf(hours, "hour")} ago`;
  return `about ${countOf(Math.round(ageMs / DAY_MS), "day")} ago`;
}

/** How a cached result says to ask PCO again. Resources reword it (they cannot pass refresh). */
export const REFRESH_HINT = "To ask PCO again, repeat the call with refresh: true.";

/**
 * The note for a result that used a cached copy: when its oldest cached part was fetched. No
 * note when nothing came from a cache: a copy fetched during this call is not a cached part,
 * even if a later step of the call read it back. It says "some or all" because the tracker
 * knows which responses were cached, not how much of the result each one decided.
 */
export function cacheNotes(tracker: FetchTracker, now: number): string[] {
  const oldest = tracker.oldestCached;
  if (oldest === undefined) return [];
  return [
    `Some or all of this result came from this server's cache. The oldest part was fetched from PCO on ${dateTimeInNewZealand(new Date(oldest))} (${roughAge(now - oldest)}). ${REFRESH_HINT}`,
  ];
}

/** Standard reminder included with every legislation result. */
export const OFFICIAL_SOURCE_NOTE =
  "Unofficial tool. Check the official version on legislation.govt.nz before relying on it; this is not legal advice.";

export const AGENCY_PILOT_NOTE =
  "Some results are agency-published records from PCO's pilot service and may be inaccurate or incomplete.";
