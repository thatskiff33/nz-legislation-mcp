/** Shared pieces for the tools that read legislation text. */
import { z } from "zod";
import {
  cleanText,
  provisionIdOf,
  provisionLinks,
  ProvisionLinksShape,
  ToolInputError,
  versionDate,
} from "./shared.js";
import {
  normalisePartLabel,
  type Enclosing,
  type Match,
  type MatchedEntry,
  type OutlineEntry,
  type Target,
} from "../text/document.js";
import type { VersionRecord } from "../api/client.js";
import { parseProvisionId, type ProvisionId } from "../domain/ids.js";
import { ProvisionIdSchema } from "../domain/schemas.js";

/** Upper bound for section/schedule labels supplied by the caller. */
const MAX_LABEL_LENGTH = 40;
/** Labels are short identifiers like "CA 1", "13", "6A", "YA 1": letters, digits, spaces, dots, hyphens. */
const LABEL_PATTERN = /^[A-Za-z0-9 .-]*$/;

export const LabelSchema = z
  .string()
  .trim()
  .max(MAX_LABEL_LENGTH)
  .regex(LABEL_PATTERN, { error: "Use the label as printed, e.g. 13, 6A or CA 1." });

/** A Part label: "2", "C" or "Part 2" (a subpart label is refused, with a pointer to subpart). */
export const PartSchema = LabelSchema.min(1).refine((value) => !/^subpart\b/iu.test(value), {
  error:
    'This is a subpart label: pass it as subpart (with part if you know it), e.g. subpart "1".',
});

/** A Subpart label: "1", "CB" or "Subpart 1" (a part label is refused, with a pointer to part). */
export const SubpartSchema = LabelSchema.min(1).refine((value) => !/^part\b/iu.test(value), {
  error: 'This is a part label: pass it as part, e.g. part "2".',
});

export const ProvisionShape = {
  part: PartSchema.optional().describe(
    'Only look inside this Part (label, e.g. "2" or "C"). Use it when a label appears more than once, e.g. clause numbers repeated across the parts of a schedule. For subparts use subpart.',
  ),
  subpart: SubpartSchema.optional().describe(
    'Only look inside this Subpart (label, e.g. "1" or "CB"). Subpart numbers often restart in each Part, so give part as well to pick one.',
  ),
  section: LabelSchema.min(1)
    .optional()
    .describe('Section (or clause) label as printed, e.g. "13", "6A" or "CA 1".'),
  schedule: LabelSchema.optional().describe(
    'Schedule label, e.g. "1". With section, finds a clause inside that schedule; alone, the whole schedule. Use "" for an unnumbered schedule.',
  ),
  provision_id: ProvisionIdSchema.optional().describe(
    'The DLM or LMS ID of one provision, e.g. "DLM1512304" (capital letters), from a provision_id in get_table_of_contents or an earlier result. Give it in place of section, schedule, part and subpart, never with them. It selects one whole section, clause, schedule, part or subpart, also where a label repeats or has changed. Subsections had no ID in the Acts checked.',
  ),
};

/** The arguments of {@link ProvisionShape}, as a tool receives them. */
interface ProvisionArgs {
  readonly section?: string | undefined;
  readonly schedule?: string | undefined;
  readonly part?: string | undefined;
  readonly subpart?: string | undefined;
  readonly provision_id?: string | undefined;
}

/**
 * What a tool says when it is given no way to pick a provision.
 *
 * @internal Exported for tests.
 */
export const NO_SELECTOR = "Provide section, schedule (or both), or provision_id.";
/**
 * What a tool says when it is given an ID and a label.
 *
 * @internal Exported for tests.
 */
export const BOTH_SELECTORS =
  "Give either provision_id, or section and schedule (with part and subpart), not both: an ID already picks one provision.";

/** Cross-field rules for {@link ProvisionShape}: labels or an ID, and at least one of them. */
export function refineProvision(args: ProvisionArgs, ctx: z.RefinementCtx): void {
  const labelled = [args.section, args.schedule, args.part, args.subpart].some(
    (value) => value !== undefined,
  );
  if (args.provision_id !== undefined && labelled) {
    ctx.addIssue({ code: "custom", message: BOTH_SELECTORS });
  } else if (
    args.provision_id === undefined &&
    args.section === undefined &&
    args.schedule === undefined
  ) {
    ctx.addIssue({ code: "custom", message: NO_SELECTOR });
  }
}

/** How a tool call picks its provision: by labels, or by one parsed ID (`id`). */
export interface Selector {
  readonly target: Target;
  /** The parsed ID when the provision is chosen by ID; otherwise undefined. */
  readonly id: ProvisionId | undefined;
}

/**
 * Turns a tool's provision arguments into what the reader matches. An ID is parsed again here,
 * so nothing but a parsed ID reaches the reader, a cache key, a message or a link, also for a
 * caller that did not go through the input schema. With an ID, the labels are not used.
 */
export function selectorOf(args: ProvisionArgs): Selector {
  if (args.provision_id === undefined) {
    const { section, schedule, part, subpart } = args;
    return { target: { section, schedule, part, subpart }, id: undefined };
  }
  const parsed = parseProvisionId(args.provision_id);
  if (!parsed.ok) throw new ToolInputError(parsed.error);
  return { target: { id: parsed.value }, id: parsed.value };
}

export const ProvisionInfoSchema = z.object({
  kind: z
    .enum(["section", "schedule", "part", "subpart"])
    .describe("A part or subpart can only be chosen by provision_id."),
  label: z.string(),
  heading: z.string(),
  schedule: z.string().nullable().describe("Schedule label if the provision is in a schedule."),
  repealed: z
    .boolean()
    .describe("True if this provision has been repealed (its text is just a marker)."),
  within: z
    .array(z.string())
    .describe('Enclosing parts and subparts, outermost first, e.g. ["Part 2", "Subpart 1"].'),
  ...ProvisionLinksShape,
});

/** Describes a matched provision, with its ID and links into the version it was read from. */
export function provisionInfo(
  entry: MatchedEntry,
  versionId: string,
): z.output<typeof ProvisionInfoSchema> {
  return {
    kind: entry.kind,
    label: cleanText(entry.label),
    heading: cleanText(entry.heading),
    schedule: entry.schedule === null ? null : cleanText(entry.schedule),
    repealed: entry.repealed,
    within: entry.within.map(describeEnclosing),
    ...provisionLinks(versionId, entry.id),
  };
}

/**
 * "Part 2" or "Subpart 1". Only code-like labels ("2", "BB", "1A") get the word: labels that
 * already carry it, or read as words ("Form 1"), are left as they are.
 */
export function describeEnclosing(enclosing: Enclosing): string {
  const label = cleanText(enclosing.label);
  const word = enclosing.kind === "part" ? "Part" : "Subpart";
  if (label === "") return word;
  return /^[A-Za-z0-9.-]+$/u.test(label) && !/^(?:sub)?part\b/iu.test(label)
    ? `${word} ${label}`
    : label;
}

/** The label without a leading "Part"/"Subpart" word, for messages. */
export const bareLabel = (label: string): string => label.replace(/^(?:sub)?part\s+/iu, "").trim();

/** "part 2", "subpart 1" or "part 2 subpart 1", for scope lines and messages. */
export function describeScope(part: string | undefined, subpart: string | undefined): string {
  return [
    part === undefined ? "" : `part ${bareLabel(part)}`,
    subpart === undefined ? "" : `subpart ${bareLabel(subpart)}`,
  ]
    .filter((s) => s !== "")
    .join(" ");
}

/**
 * When a part or subpart was given but no such element exists, a hint if the label exists as the
 * other kind (a subpart passed as part, or a part passed as subpart); otherwise "".
 */
export function scopeHint(
  outline: readonly OutlineEntry[],
  part: string | undefined,
  subpart: string | undefined,
): string {
  const find = (kind: "part" | "subpart", label: string): OutlineEntry | undefined =>
    outline.find(
      (e) => e.kind === kind && normalisePartLabel(e.label) === normalisePartLabel(label),
    );
  if (part !== undefined && find("part", part) === undefined) {
    const asSubpart = find("subpart", part);
    if (asSubpart !== undefined) {
      const home = asSubpart.within.filter((w) => w.kind === "part").at(-1);
      const label = bareLabel(part);
      return home === undefined
        ? ` "${label}" is a subpart: pass subpart "${label}".`
        : ` "${label}" is a subpart (in ${describeEnclosing(home)}): pass subpart "${label}" with part "${bareLabel(home.label)}".`;
    }
  }
  if (
    subpart !== undefined &&
    find("subpart", subpart) === undefined &&
    find("part", subpart) !== undefined
  ) {
    return ` "${bareLabel(subpart)}" is a part: pass part "${bareLabel(subpart)}".`;
  }
  return "";
}

/** Human description of a provision request, for messages. */
export function describeTarget(section: string | undefined, schedule: string | undefined): string {
  if (section !== undefined && schedule !== undefined) {
    return `clause ${section} of schedule ${schedule === "" ? "(unnumbered)" : schedule}`;
  }
  if (section !== undefined) return `section ${section}`;
  return `schedule ${schedule === "" || schedule === undefined ? "(unnumbered)" : schedule}`;
}

/**
 * What a matched element is, in words, with what it sits in where its label alone would not say
 * which one it is: part and subpart labels restart in each schedule and each Part, and clause
 * numbers in each part of a schedule.
 *
 *   "section 5"                       a section of the body
 *   "schedule 2"                      a whole schedule
 *   "clause 3 of schedule 1"          a clause, and "clause 1 of Part 2 of schedule 1"
 *   "Part 2"                          a part of the body, and "Part B of schedule 21"
 *   "Subpart 2 of Part 3"             a subpart, with every part or subpart around it
 *
 * `within` is the enclosing parts and subparts as a tool's `provision` output gives them
 * ("Part 2", "Subpart 1"), outermost first. For an outline entry, use {@link describeEntry}.
 */
export function describeProvision(provision: {
  readonly kind: MatchedEntry["kind"];
  readonly label: string;
  readonly schedule: string | null;
  readonly within: readonly string[];
}): string {
  const named = (label: string): string => (label === "" ? "(unnumbered)" : label);
  const label = cleanText(provision.label);
  if (provision.kind === "schedule") return `schedule ${named(label)}`;
  if (provision.kind === "section" && provision.schedule === null) {
    return `section ${named(label)}`;
  }
  // "Part (unnumbered)", as for a section or schedule with no label.
  const partName = describeEnclosing({
    kind: provision.kind === "part" ? "part" : "subpart",
    label,
  });
  const own =
    provision.kind === "section"
      ? `clause ${named(label)}`
      : `${partName}${label === "" ? " (unnumbered)" : ""}`;
  const around = [...provision.within].reverse();
  const home =
    provision.schedule === null ? [] : [`schedule ${named(cleanText(provision.schedule))}`];
  return [own, ...around, ...home].join(" of ");
}

/** {@link describeProvision} for an outline entry the reader matched. */
export function describeEntry(entry: MatchedEntry): string {
  return describeProvision({ ...entry, within: entry.within.map(describeEnclosing) });
}

/**
 * The message when no selectable element has the ID. It gives no reason as fact: the ID may be
 * another document's, or belong to something these versions do not have. `versionIds` are the
 * versions that were read (one, or the two sides of a comparison).
 */
export function idNotFound(id: ProvisionId, versionIds: readonly string[]): string {
  const [first, second] = versionIds;
  const where =
    second === undefined
      ? { place: String(first), has: "this version does not have" }
      : {
          place: `either version (${String(first)} and ${second})`,
          has: "neither version has",
        };
  return `No section, clause, schedule, part or subpart with the ID ${id} was found in ${where.place}. The ID may belong to other legislation, or to a provision that ${where.has}. Other things have IDs too and cannot be read on their own (cross-headings, definitions, defined terms, cross-references, history notes and the document itself): an ID copied from a website anchor may be one of these. Use get_table_of_contents to see the IDs in a version.`;
}

/** How the duplicate-label note says to choose another match. Resources reword both forms. */
export const CHOOSE_BY_PART = "Pass part (and subpart) to choose another.";
export const CHOOSE_BY_PART_OR_ID =
  "Pass part (and subpart), or its provision_id, to choose another.";

/** A note when the same label matched more than once, explaining which was used. */
export function duplicatesNote(matches: readonly Match[], chosen: OutlineEntry): string | null {
  if (matches.length < 2) return null;
  const place = (e: OutlineEntry): string =>
    `${e.within.length > 0 ? `in ${e.within.map(describeEnclosing).join(" > ")}` : "at the top level"}${e.repealed ? " (repealed)" : ""}`;
  // Each match's ID, where it has one, so the caller can name the one it wants exactly.
  const describe = (e: OutlineEntry): string => {
    const id = provisionIdOf(e.id);
    return `${place(e)}${id === null ? "" : `, provision_id ${id}`}`;
  };
  const list = matches.map((m) => describe(m.entry)).join("; ");
  // An ID picks another match exactly, where the note gives the ID of one that was not used
  // (the ID of the one that was used chooses nothing new).
  const chosenId = provisionIdOf(chosen.id);
  const otherHasId = matches.some((m) => {
    const id = provisionIdOf(m.entry.id);
    return id !== null && id !== chosenId;
  });
  const how =
    chosen.kind === "schedule"
      ? "Duplicated schedules are usually a repealed and a current version."
      : otherHasId
        ? CHOOSE_BY_PART_OR_ID
        : CHOOSE_BY_PART;
  return `This label appears ${String(matches.length)} times (${list}). Used the one ${describe(chosen)}. ${how}`;
}

/** Suggests nearby labels when a provision is not found. */
export function suggestLabels(outline: readonly OutlineEntry[], wanted: string): string[] {
  const sections = outline.filter((e) => e.kind === "section" && e.schedule === null);
  const head = String(wanted.trim().toLowerCase().split(/\s+/u)[0]);
  // Try the first word, then without trailing letters ("6b" -> "6" finds 6 and 6A).
  for (const prefix of [head, head.replace(/[a-z]+$/u, "")]) {
    if (prefix === "") continue;
    const close = sections.filter((e) => e.label.toLowerCase().startsWith(prefix));
    if (close.length > 0) return close.slice(0, 8).map((e) => e.label);
  }
  return sections.slice(0, 8).map((e) => e.label);
}

export const VersionInfoShape = {
  work_id: z.string(),
  version_id: z.string(),
  version_date: z.string().nullable(),
};

export function versionInfo(record: VersionRecord): {
  work_id: string;
  version_id: string;
  version_date: string | null;
} {
  return {
    work_id: record.work_id,
    version_id: record.version_id,
    version_date: versionDate(record.version_id),
  };
}

export const TEXT_SOURCE_NOTE =
  'Text extracted from the official XML on legislation.govt.nz. Formatting is simplified (tables as rows, graphics omitted). Not included: the "Defined in this Act" lists, "Compare" notes and editorial notes. Check the official version on legislation.govt.nz for the exact layout, any graphics and these notes.';
