/**
 * Parsing, formatting and URL building for Legislation API identifiers.
 *
 *   work_id    = {type}_{subtype}_{year}_{number}                 e.g. act_public_2007_97
 *   version_id = {work_id}_{language}_{date}{suffix}              e.g. act_public_2007_97_en_2025-05-29B
 *
 * Segments never contain underscores, so `_` is a safe separator. Agency-harvested records
 * carry a `~` prefix on year, number and/or date: those values are provisional and may change.
 *
 * The suffix is one or more letters, added to keep IDs unique when two versions share a date at
 * the moment one is added (PCO email, 17 December 2026). Our design choice from that: a letter
 * is never read as an order in time, or as a sign that another version shares the date. In a
 * check of one Act on 18 December 2026, 11 of 12 lettered versions were the only version of
 * their date. See docs/api-notes.md.
 *
 *   provision_id = DLM or LMS, then 1 to 12 digits              e.g. DLM1512304, LMS268933
 *
 * The `id` that PCO's XML gives an element: here, a provision, part, subpart or schedule. PCO
 * said (email, 17 December 2026, summarised) that a DLM ID is stable across versions and unique
 * across the whole corpus, that newer IDs may start with LMS, that IDs are given to provisions
 * and to other elements (parts, schedules and a document's root element are examples) when
 * they are first created, and that an element keeps its ID for its lifetime, across versions. See docs/api-notes.md.
 */
import {
  ID_LANGUAGE,
  ID_SUBTYPES,
  ID_TYPE_BY_LEGISLATION_TYPE,
  WEBSITE_ORIGIN,
  type IdType,
} from "./vocabulary.js";

/**
 * Upper bound on identifier length; real identifiers are well under 80 characters.
 *
 * @internal Exported for tests.
 */
export const MAX_ID_LENGTH = 120;

const ID_TYPES = Object.values(ID_TYPE_BY_LEGISLATION_TYPE);

// Segment grammars (ASCII only). Number: digits, optional capital letter, optional hyphen and
// short capital/digit tail (docs example "96-B"). Date: ISO date plus up to 8 capital letters
// that keep IDs unique (docs: "one or more letters").
const YEAR_RE = /^~?\d{4}$/;
const NUMBER_RE = /^~?\d{1,7}[A-Z]?(?:-[A-Z0-9]{1,4})?$/;
const DATE_RE = /^~?\d{4}-\d{2}-\d{2}[A-Z]{0,8}$/;

/**
 * The one format of a DLM or LMS ID. Capital letters only, like the other identifiers here: the
 * IDs are upper case in PCO's XML and in the website's anchors, and a lower-case form is refused,
 * not guessed at.
 */
const PROVISION_ID_RE = /^(?:DLM|LMS)\d{1,12}$/;

/** Brand: only this module's parsers can produce a WorkId, a VersionId or a ProvisionId. */
declare const parsed: unique symbol;

export interface WorkId {
  readonly [parsed]: true;
  readonly type: IdType;
  readonly subtype: string;
  /** Year segment as published, including any `~` prefix. */
  readonly year: string;
  /** Number segment as published, including any `~` prefix. */
  readonly number: string;
  /** True when any segment is a provisional (`~`) value that may change. */
  readonly provisional: boolean;
}

export interface VersionId {
  readonly [parsed]: true;
  readonly work: WorkId;
  readonly language: typeof ID_LANGUAGE;
  /** Calendar date of the version (YYYY-MM-DD), without `~` or suffix. */
  readonly date: string;
  /** Letters that keep the ID unique, e.g. `B`. Empty if none. Not an order within the day. */
  readonly suffix: string;
  /** True when the date segment itself carries a `~` (provisional) prefix. */
  readonly dateProvisional: boolean;
  /** True when the work or the date segment is provisional. */
  readonly provisional: boolean;
}

/** A DLM or LMS ID that has passed {@link parseProvisionId}. */
export type ProvisionId = string & { readonly [parsed]: true };

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

function isIdType(value: string): value is IdType {
  return (ID_TYPES as readonly string[]).includes(value);
}

function isRealDate(year: number, month: number, day: number): boolean {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function parseWorkSegments(segments: readonly string[], raw: string): ParseResult<WorkId> {
  const [type, subtype, year, number] = segments;
  if (segments.length !== 4 || type === undefined || subtype === undefined) {
    return fail(
      `${JSON.stringify(raw)} is not a work_id. Expected {type}_{subtype}_{year}_{number}, e.g. act_public_2007_97.`,
    );
  }
  if (!isIdType(type)) {
    return fail(`Unknown type ${JSON.stringify(type)}. Expected one of: ${ID_TYPES.join(", ")}.`);
  }
  const subtypes: readonly string[] = ID_SUBTYPES[type];
  if (!subtypes.includes(subtype)) {
    return fail(
      `Unknown subtype ${JSON.stringify(subtype)} for ${type}. Expected one of: ${subtypes.join(", ")}.`,
    );
  }
  if (year === undefined || !YEAR_RE.test(year)) {
    return fail(`Invalid year segment ${JSON.stringify(year)}. Expected four digits, e.g. 2007.`);
  }
  if (number === undefined || !NUMBER_RE.test(number)) {
    return fail(`Invalid number segment ${JSON.stringify(number)}. Expected digits, e.g. 97.`);
  }
  const value = {
    type,
    subtype,
    year,
    number,
    provisional: year.startsWith("~") || number.startsWith("~"),
  } satisfies Omit<WorkId, typeof parsed>;
  return { ok: true, value: value as WorkId };
}

/** Parses a `work_id`. Never throws. */
export function parseWorkId(input: string): ParseResult<WorkId> {
  if (input.length === 0 || input.length > MAX_ID_LENGTH) {
    return fail(`work_id must be 1 to ${String(MAX_ID_LENGTH)} characters.`);
  }
  return parseWorkSegments(input.split("_"), input);
}

/** Parses a `version_id`. Never throws. */
export function parseVersionId(input: string): ParseResult<VersionId> {
  if (input.length === 0 || input.length > MAX_ID_LENGTH) {
    return fail(`version_id must be 1 to ${String(MAX_ID_LENGTH)} characters.`);
  }
  const segments = input.split("_");
  const dateSegment = segments[5];
  if (segments.length !== 6 || dateSegment === undefined) {
    return fail(
      `${JSON.stringify(input)} is not a version_id. Expected {work_id}_en_{YYYY-MM-DD}, e.g. act_public_2007_97_en_2025-05-29.`,
    );
  }
  const work = parseWorkSegments(segments.slice(0, 4), segments.slice(0, 4).join("_"));
  if (!work.ok) return work;

  const language = segments[4];
  if (language !== ID_LANGUAGE) {
    return fail(
      `Unsupported language ${JSON.stringify(language)}. Only "${ID_LANGUAGE}" is published.`,
    );
  }
  if (!DATE_RE.test(dateSegment)) {
    return fail(
      `Invalid version date ${JSON.stringify(dateSegment)}. Expected YYYY-MM-DD, e.g. 2025-05-29.`,
    );
  }
  // Grammar is validated above: optional "~", ten-character date, then 0-8 suffix letters.
  const tilde = dateSegment.startsWith("~");
  const body = tilde ? dateSegment.slice(1) : dateSegment;
  const date = body.slice(0, 10);
  const suffix = body.slice(10);
  if (!isRealDate(Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10)))) {
    return fail(`"${date}" is not a real calendar date.`);
  }
  const value = {
    work: work.value,
    language: ID_LANGUAGE,
    date,
    suffix,
    dateProvisional: tilde,
    provisional: work.value.provisional || tilde,
  } satisfies Omit<VersionId, typeof parsed>;
  return { ok: true, value: value as VersionId };
}

/**
 * Parses a DLM or LMS ID (`provision_id`). Never throws. The error does not repeat the input.
 */
export function parseProvisionId(input: string): ParseResult<ProvisionId> {
  if (!PROVISION_ID_RE.test(input)) {
    return fail(
      "provision_id must be DLM or LMS (capital letters) followed by 1 to 12 digits, e.g. DLM1512304.",
    );
  }
  return { ok: true, value: input as ProvisionId };
}

/**
 * Formats a work identifier. Inverse of {@link parseWorkId}.
 *
 * @internal Exported for tests.
 */
export function formatWorkId(work: WorkId): string {
  return [work.type, work.subtype, work.year, work.number].join("_");
}

/**
 * Formats a version identifier. Exact inverse of {@link parseVersionId}.
 *
 * @internal Exported for tests.
 */
export function formatVersionId(version: VersionId): string {
  const date = `${version.dateProvisional ? "~" : ""}${version.date}${version.suffix}`;
  return [formatWorkId(version.work), version.language, date].join("_");
}

/**
 * Website formats we can build URLs for. `pdf_original_scan` (pre-2008 as-enacted scans) is
 * deliberately excluded: use the link the API returns for it.
 */
export type WebsiteFormat = "html" | "pdf" | "xml";

/**
 * Builds the canonical, dated legislation.govt.nz URL for a version and format.
 * Returns `undefined` for provisional (agency-harvested) identifiers, whose documents live on
 * agency websites under other URL patterns: use the links the API returns for those.
 */
export function websiteUrl(version: VersionId, format: WebsiteFormat): string | undefined {
  if (version.provisional) return undefined;
  const base = `${workUrl(version)}/${version.date}${version.suffix}`;
  return format === "html" ? `${base}/` : `${base}.${format}`;
}

/** The legislation.govt.nz address of a version's work, up to and including the language. */
function workUrl(version: VersionId): string {
  const { type, subtype, year, number } = version.work;
  return `${WEBSITE_ORIGIN}/${type}/${subtype}/${year}/${number}/${version.language}`;
}

/** The two website links to one provision (or part, subpart or schedule) of a version. */
export interface ProvisionUrls {
  /** The dated page of the version that was read, at this provision's anchor. */
  readonly dated: string;
  /** The website's "latest" address for this ID. */
  readonly latest: string;
}

/**
 * Builds the legislation.govt.nz links to a provision from its DLM or LMS ID. Both are built from
 * parsed identifiers only.
 *
 *  - `dated`: the version's dated page ({@link websiteUrl}) with `#{id}`. The dated pages
 *    checked carried the IDs as anchors (18 and 19 December 2026).
 *  - `latest`: `.../{language}/latest/{id}`. PCO said (email, 17 December 2026) that the website
 *    redirects an ID appended to a document address to the latest version that contains it. It
 *    is not tied to one dated version. The server never requests it: it is for a reader's browser.
 *
 * Returns `undefined` for provisional (agency-harvested) identifiers, as {@link websiteUrl} does.
 */
export function provisionUrls(version: VersionId, id: ProvisionId): ProvisionUrls | undefined {
  const page = websiteUrl(version, "html");
  if (page === undefined) return undefined;
  return { dated: `${page}#${id}`, latest: `${workUrl(version)}/latest/${id}` };
}
